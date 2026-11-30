import argparse
import asyncio
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import signal
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    FlowStatus, IdReusePolicy, PullWorkerOptions, Registry, RpcLockConflictError,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)
import httpx

from account import INTAKE, VendorAccount
from models import ACCOUNTS, Document, account_for
from translation import DOCUMENT, OUTCOME, STATE, Translation, TranslationState


class Application:
    def __init__(self, address: str, cache_path: Path):
        self.account = VendorAccount(self)
        self.translation = Translation(self)
        self.registry = Registry([self.account, self.translation], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(str(cache_path), 1 << 28))
        self.dex = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.address = address

    async def close(self) -> None:
        await self.dex.close()
        self.cache.close()

    async def run_worker(self, vendor_url: str) -> None:
        options = WorkerOptions(
            server_address=self.address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=256,
                min_open_slots=64,
                reserved_rpc_tasks=16,
                stop_drain_timeout=timedelta(seconds=5),
            ),
        )
        shutdown = asyncio.Event()
        for signum in (signal.SIGINT, signal.SIGTERM):
            asyncio.get_running_loop().add_signal_handler(signum, shutdown.set)

        async with httpx.AsyncClient(
            base_url=vendor_url,
            timeout=httpx.Timeout(None, connect=10, pool=10, write=30),
            limits=httpx.Limits(max_connections=120, max_keepalive_connections=25),
            trust_env=False,
        ) as self.vendor:
            worker = AsyncWorker(self.registry, self.cache, options)
            worker_task = asyncio.create_task(worker.start())
            shutdown_task = asyncio.create_task(shutdown.wait())
            try:
                await worker.wait_pull_registered(timeout=20)
                print(f"Worker ready (PID {os.getpid()})", flush=True)
                await asyncio.wait(
                    (worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                shutdown_task.cancel()
                await worker.close()
                await worker_task

    async def start_translation(
        self, document: Document, *, previous_run: str | None = None,
    ) -> dict:
        number = translation_number(document.submission_number)
        if previous_run is None:
            payload = json.dumps(asdict(document), sort_keys=True).encode()
            request_id = "submit-" + sha256(payload).hexdigest()
            reuse = IdReusePolicy.DISALLOW
        else:
            request_id = "retry-after-" + previous_run
            reuse = IdReusePolicy.ALLOW_IF_NOT_RUNNING
        options = StartFlowOptions(
            id_reuse_policy=reuse, request_id=request_id, ignore_already_started=True,
        ).with_attribute(DOCUMENT, document).with_attribute(STATE, TranslationState())
        run_id = await self.dex.start_flow(self.translation, number, 0, options)
        return {
            "submission_number": document.submission_number,
            "translation_number": number,
            "run_id": run_id,
            "account": document.account,
        }

    async def get_translation(self, number: str) -> dict:
        run = await self.dex.describe_flow(number)
        values = await self.dex.get_attributes(number, DOCUMENT, STATE, OUTCOME)
        document = values.get(DOCUMENT)
        if document is None:
            raise ValueError(f"Unknown translation {number}")
        state = values[STATE]
        outcome = values.get(OUTCOME)
        return {
            **asdict(document),
            "translation_number": number,
            "run_id": run.run_id,
            "dex_status": run.status.value,
            "phase": state.phase,
            "stop_requested": state.stop_requested,
            "outcome": asdict(outcome) if outcome is not None else None,
        }

    async def retry_translation(self, number: str) -> dict:
        run = await self.dex.describe_flow(number)
        values = await self.dex.get_attributes(number, DOCUMENT, STATE)
        state = values.get(STATE)
        if run.status is FlowStatus.RUNNING or state is None or state.phase == "translated":
            raise ValueError("Retry requires a closed failed or stopped translation")
        return await self.start_translation(values[DOCUMENT], previous_run=run.run_id)

    async def stop_translation(self, number: str) -> dict:
        run = await self.dex.describe_flow(number)
        try:
            phase = await self.control_rpc(
                self.translation.request_stop, number, run.run_id,
            )
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            phase = (await self.get_translation(number))["phase"]
        return {"translation_number": number, "run_id": run.run_id, "phase": phase}

    async def get_account(self, account: str) -> dict:
        try:
            values = await self.dex.get_attributes(account, INTAKE)
            intake = values.get(INTAKE)
        except FlowNotFoundError:
            intake = None
        if intake is None:
            return {"account": account, "mode": "closed", "waiting": 0, "translating": 0}
        return {
            "account": account,
            "mode": intake.mode,
            "waiting": len(intake.waiting),
            "translating": len(intake.running),
        }

    async def close_account(self, account: str) -> dict:
        try:
            run = await self.dex.describe_flow(account)
            mode = await self.control_rpc(self.account.close_intake, account, run.run_id)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            mode = "closed"
        return {"account": account, "mode": mode}

    async def control_rpc(self, method, flow_id: str, run_id: str) -> str:
        delay = 0.05
        while True:
            try:
                return await self.dex.invoke_rpc(method, flow_id, run_id=run_id)
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 0.5)


def translation_number(value: str) -> str:
    if not re.fullmatch(r"[ST]-[A-Za-z0-9_-]{1,64}", value):
        raise ValueError("Use an S- submission number or T- translation number")
    return "T-" + value[2:]


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Dex document translation controller")
    parser.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    subcommands = parser.add_subparsers(dest="command", required=True)
    subcommands.add_parser("worker", help="Run the Dex worker")
    submit = subcommands.add_parser("submit", help="Submit a document")
    submit.add_argument("customer_id")
    submit.add_argument("document_name")
    submit.add_argument("target_language")
    submit.add_argument("--submission-number", help="Reuse this S- number after an uncertain submit")
    for command in ("status", "stop", "retry"):
        subcommands.add_parser(command).add_argument("number")
    subcommands.add_parser("accounts")
    for command in ("account", "close"):
        subcommands.add_parser(command).add_argument("account", choices=ACCOUNTS)
    return parser.parse_args()


async def command(app: Application, args: argparse.Namespace):
    if args.command == "submit":
        fields = (args.customer_id, args.document_name, args.target_language)
        if not all(field.strip() and len(field) <= 4096 for field in fields):
            raise ValueError("Customer ID, document name, and target language require 1–4096 characters")
        number = args.submission_number if args.submission_number is not None else f"S-{uuid4().hex}"
        if not number.startswith("S-"):
            raise ValueError("Submission numbers start with S-")
        document = Document(number, *fields, account_for(args.customer_id))
        try:
            return await app.start_translation(document)
        except (TimeoutError, DexServiceError):
            print(f"Submission reference for a safe retry: {number}", file=sys.stderr)
            raise
    if args.command in {"status", "stop", "retry"}:
        number = translation_number(args.number)
        if args.command == "status":
            return await app.get_translation(number)
        if args.command == "stop":
            return await app.stop_translation(number)
        return await app.retry_translation(number)
    if args.command == "accounts":
        return await asyncio.gather(*(app.get_account(account) for account in ACCOUNTS))
    if args.command == "account":
        return await app.get_account(args.account)
    return await app.close_account(args.account)


async def main() -> None:
    args = arguments()
    Path(".dex").mkdir(exist_ok=True)
    with TemporaryDirectory(dir=".dex", prefix=f"{args.command}-") as cache_path:
        app = Application(args.dex_address, Path(cache_path))
        try:
            if args.command == "worker":
                vendor_url = os.getenv("DEX_TEST_SERVICES_URL")
                if not vendor_url:
                    raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")
                await app.run_worker(vendor_url)
            else:
                async with asyncio.timeout(30):
                    result = await command(app, args)
                print(json.dumps(result, indent=2))
        finally:
            await app.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (DexServiceError, OSError, TimeoutError, ValueError) as error:
        sys.exit(str(error) or type(error).__name__)

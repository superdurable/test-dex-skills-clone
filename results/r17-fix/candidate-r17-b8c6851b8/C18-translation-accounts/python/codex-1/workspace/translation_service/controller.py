from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import os
import re
import signal
import tempfile
import uuid
from contextlib import suppress
from dataclasses import asdict
from pathlib import Path

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from .workflows import (
    ACCOUNTS, DOCUMENT, PROGRESS, RECEIPT, TRANSLATION_NUMBER, VENDOR_BOUND, VIEW,
    AccountIntake, Document, IntakeView, Services, Submission, Translation, account_for,
)


def number(prefix: str):
    def parse(value: str) -> str:
        if not re.fullmatch(f"{prefix}-[0-9a-f]{{32}}", value):
            raise argparse.ArgumentTypeError(f"expected {prefix}- followed by 32 lowercase hex digits")
        return value
    return parse


def field(value: str) -> str:
    if not value.strip() or len(value.encode()) > 4096:
        raise argparse.ArgumentTypeError("expected nonblank text of at most 4096 bytes")
    return value


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Dex translation service controller")
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker")
    submit = commands.add_parser("submit", help="register a document and immediately return its numbers")
    submit.add_argument("customer_id", type=field)
    submit.add_argument("document_name", type=field)
    submit.add_argument("target_language", type=field)
    submit.add_argument("--submission-number", type=number("S"))

    submission = commands.add_parser("submission", help="look up a submission receipt")
    submission.add_argument("submission_number", type=number("S"))
    for name, help_text in (
        ("translation", "look up a translation"),
        ("stop", "stop a translation by its translation number"),
        ("retry", "re-offer a stopped or failed translation"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("translation_number", type=number("T"))
        if name in ("stop", "retry"):
            command.add_argument("--request-id")
            command.add_argument("--attempt", type=int, help="target this specific attempt")
    commands.add_parser("accounts", help="read state for all four accounts")
    account = commands.add_parser("account", help="read one account")
    account.add_argument("account", choices=ACCOUNTS)
    close = commands.add_parser("close-account", help="close the current intake and drain running work")
    close.add_argument("account", choices=ACCOUNTS)
    close.add_argument("--run-id", help="target this specific intake run")
    return parser.parse_args()


async def run_worker(services: Services, registry: Registry, cache, address: str) -> None:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not base_url:
        raise ValueError("set DEX_TEST_SERVICES_URL for the worker")
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=160, reserved_rpc_tasks=20),
        ),
    )
    async with httpx.AsyncClient(
        base_url=base_url,
        timeout=httpx.Timeout(VENDOR_BOUND.total_seconds() + 30, connect=10, pool=30),
        limits=httpx.Limits(max_connections=120),
        trust_env=False,
    ) as http:
        services.http = http
        worker_task = asyncio.create_task(worker.start())
        shutdown_task = asyncio.create_task(shutdown.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print(json.dumps({"worker_pid": os.getpid(), "server": address, "status": "ready"}), flush=True)
            await asyncio.wait((worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            shutdown_task.cancel()
            with suppress(asyncio.CancelledError):
                await shutdown_task
            await worker.close()
            await worker_task


async def submit(client: AsyncClient, flow: Submission, args: argparse.Namespace) -> dict:
    submission_number = args.submission_number or f"S-{uuid.uuid4().hex}"
    translation_number = f"T-{submission_number[2:]}"
    document = Document(
        submission_number, translation_number, account_for(args.customer_id),
        args.customer_id, args.document_name, args.target_language,
    )
    request_id = hashlib.sha256(
        json.dumps(asdict(document), sort_keys=True).encode(),
    ).hexdigest()
    try:
        async with asyncio.timeout(20):
            run_id = await client.start_flow(
                flow, submission_number, None,
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                    request_id=request_id,
                    ignore_already_started=True,
                ).with_attribute(RECEIPT, document),
            )
    except TimeoutError as error:
        raise RuntimeError(f"Timed out confirming submission {submission_number}") from error
    except DexServiceError as error:
        raise RuntimeError(f"Submission {submission_number} returned {error}") from error
    return {
        "submission_number": submission_number,
        "translation_number": translation_number,
        "account": document.account,
        "run_id": run_id,
    }


async def read_account(client: AsyncClient, account: str) -> dict:
    try:
        run = await client.describe_flow(account)
        values = await client.get_attributes(account, VIEW, run_id=run.run_id)
    except FlowNotFoundError:
        return {"account": account, "run_id": None, **asdict(IntakeView("closed"))}
    return {"account": account, "run_id": run.run_id, **asdict(values[VIEW])}


async def close_account(services: Services, account: str, run_id: str | None) -> dict:
    client = services.client
    try:
        run = await client.describe_flow(account, run_id=run_id or "")
    except FlowNotFoundError:
        return {"account": account, "run_id": run_id, **asdict(IntakeView("closed"))}
    if run.status == FlowStatus.RUNNING:
        try:
            view = await client.invoke_rpc(services.account.close_intake, account, run_id=run.run_id)
            return {"account": account, "run_id": run.run_id, **asdict(view)}
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
    values = await client.get_attributes(account, VIEW, run_id=run.run_id)
    return {"account": account, "run_id": run.run_id, **asdict(values[VIEW])}


async def run_command(args: argparse.Namespace, services: Services, submission: Submission):
    client = services.client
    if args.command == "submit":
        return await submit(client, submission, args)
    if args.command == "submission":
        values = await client.get_attributes(args.submission_number, RECEIPT, TRANSLATION_NUMBER)
        status = "translation_created" if values.get(TRANSLATION_NUMBER) else "received"
        return {**asdict(values[RECEIPT]), "status": status}
    if args.command == "accounts":
        return await asyncio.gather(*(read_account(client, account) for account in ACCOUNTS))
    if args.command == "account":
        return await read_account(client, args.account)
    if args.command == "close-account":
        return await close_account(services, args.account, args.run_id)

    translation_number = args.translation_number
    run = await client.describe_flow(translation_number)
    values = await client.get_attributes(translation_number, DOCUMENT, PROGRESS, run_id=run.run_id)
    progress = values[PROGRESS]
    document = values[DOCUMENT]
    if args.command in ("stop", "retry") and run.status == FlowStatus.RUNNING:
        method = (
            services.translation.stop_translation if args.command == "stop"
            else services.translation.retry_translation
        )
        try:
            progress = await client.invoke_rpc(
                method, translation_number, args.attempt if args.attempt is not None else progress.attempt,
                run_id=run.run_id, options=RPCInvokeOptions(request_id=args.request_id),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            values = await client.get_attributes(translation_number, PROGRESS, run_id=run.run_id)
            progress = values[PROGRESS]
    return {**asdict(document), **asdict(progress), "run_id": run.run_id}


async def run(args: argparse.Namespace) -> None:
    interval = int(os.environ.get("TRANSLATION_POLL_SECONDS", "5"))
    if interval < 1:
        raise ValueError("TRANSLATION_POLL_SECONDS must be positive")
    services = Services(interval)
    services.account = AccountIntake(services)
    services.translation = Translation(services)
    submission = Submission(services)
    registry = Registry(
        [submission, services.account, services.translation], allow_async_handlers=True,
    )
    cache_root = Path(".dex-cache")
    cache_root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache_root) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 1 << 28))
        client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
        services.client = client
        try:
            if args.command == "worker":
                await run_worker(services, registry, cache, args.server)
            else:
                async with asyncio.timeout(25):
                    result = await run_command(args, services, submission)
                print(json.dumps(result, indent=2))
        finally:
            await client.close()
            cache.close()


def main() -> None:
    args = parse_args()
    logging.basicConfig(level=logging.WARNING)
    try:
        asyncio.run(run(args))
    except TimeoutError as error:
        raise SystemExit("Timed out waiting for Dex") from error
    except (DexServiceError, ValueError, RuntimeError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()

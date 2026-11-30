import argparse
import asyncio
import json
import logging
import os
import signal
import tempfile
from contextlib import asynccontextmanager
from dataclasses import asdict, replace
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    FlowStatus, PullWorkerOptions, Registry, RpcLockConflictError,
    WorkerOptions, open_blob_cache,
)

from account_flow import AccountFlow, AccountState, INTAKE, counts
from model import ACCOUNTS, RUNNING_LIMIT, Document, Work, customer_account
from submission_flow import (
    ADMISSION, SUBMISSION, SubmissionFlow, ensure_account, start_submission,
)
from translation_flow import CALL_TIMEOUT, JOB, JOB_STATE, TranslationFlow


class Application:
    def __init__(self, address, cache, vendor=None):
        self.vendor = vendor
        self.translation = TranslationFlow(self)
        self.account = AccountFlow(self)
        self.submission = SubmissionFlow(self)
        self.registry = Registry(
            [self.translation, self.account, self.submission], allow_async_handlers=True,
        )
        self.client = AsyncClient(self.registry, cache, ClientOptions(server_address=address))


@asynccontextmanager
async def application(address, vendor=None):
    with tempfile.TemporaryDirectory(prefix=".dex-cache-", dir=Path(__file__).resolve().parent) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 32 << 20))
        try:
            app = Application(address, cache, vendor)
            try:
                yield app, cache
            finally:
                await app.client.close()
        finally:
            cache.close()


async def worker_main(address: str) -> None:
    base_url = os.environ["DEX_TEST_SERVICES_URL"]
    limit = len(ACCOUNTS) * RUNNING_LIMIT
    async with httpx.AsyncClient(
        base_url=base_url,
        timeout=httpx.Timeout(CALL_TIMEOUT.total_seconds(), connect=10.0),
        limits=httpx.Limits(max_connections=limit, max_keepalive_connections=limit),
    ) as vendor:
        async with application(address, vendor) as (app, cache):
            worker = AsyncWorker(
                app.registry, cache, WorkerOptions(
                    server_address=address,
                    pull=PullWorkerOptions(
                        max_concurrent_tasks=limit + 40,
                        reserved_rpc_tasks=16,
                        stop_drain_timeout=timedelta(seconds=5),
                    ),
                ),
            )
            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, stop.set)

            running = asyncio.create_task(worker.start())
            stopping = asyncio.create_task(stop.wait())
            ready = asyncio.create_task(worker.wait_pull_registered(timeout=30))
            try:
                await asyncio.wait((running, stopping, ready), return_when=asyncio.FIRST_COMPLETED)
                if ready.done():
                    await ready
                    print(f"Worker ready (PID {os.getpid()})", flush=True)
                    await asyncio.wait((running, stopping), return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in (ready, stopping):
                    task.cancel()
                await asyncio.gather(ready, stopping, return_exceptions=True)
                await worker.close()
                await running


async def locked_rpc(app, method, flow_id):
    # Lock conflicts occur before a handler runs. Back off briefly as the
    # dispatcher or other operator releases its short critical section.
    delay = 0.02
    for attempt in range(10):
        try:
            return await app.client.invoke_rpc(method, flow_id)
        except RpcLockConflictError:
            if attempt == 9:
                raise
            await asyncio.sleep(delay)
            delay = min(delay * 2, 0.5)


async def get_submission(app, flow_id):
    data = await app.client.get_attributes(flow_id, SUBMISSION, ADMISSION)
    work = data[SUBMISSION]
    return {
        "submission_number": work.document.submission_number,
        "translation_number": work.translation_number,
        "account": work.document.account,
        "attempt": work.attempt,
        "admission": data[ADMISSION],
    }


async def find_translation(app, number):
    # Each attempt has an immutable Dex ID. Follow the contiguous retry chain
    # while exposing the same public translation number on every attempt.
    data = await app.client.get_attributes(number, JOB)
    work = data[JOB]
    while True:
        info = await app.client.describe_flow(work.job_flow_id)
        data = await app.client.get_attributes(work.job_flow_id, JOB_STATE)
        state = data[JOB_STATE]
        if info.status == FlowStatus.RUNNING:
            return work, info, state, None
        next_work = work.next_attempt()
        try:
            pending = await get_submission(app, next_work.submission_flow_id)
        except FlowNotFoundError:
            return work, info, state, None
        try:
            await app.client.describe_flow(next_work.job_flow_id)
        except FlowNotFoundError:
            return work, info, state, pending
        work = next_work


async def run_command(app, args):
    if args.command == "submit":
        number = uuid4().hex
        account = customer_account(args.customer_id)
        document = Document(
            f"S-{number}", args.customer_id, args.document_name, args.target_language, account,
        )
        work = Work(document, f"T-{number}")
        await start_submission(app, work)
        return {
            "submission_number": document.submission_number,
            "translation_number": work.translation_number,
            "account": account,
        }

    if args.command == "submission":
        return await get_submission(app, args.submission_number)

    if args.command == "accounts":
        async def read_account(account):
            try:
                attributes = await app.client.get_attributes(account, INTAKE)
                state = attributes[INTAKE]
            except FlowNotFoundError:
                state = AccountState()
            return {"account": account, **asdict(counts(state))}

        return await asyncio.gather(*(read_account(account) for account in ACCOUNTS))

    if args.command == "close":
        await ensure_account(app, args.account)
        result = await locked_rpc(app, app.account.close_intake, args.account)
        return {"account": args.account, **asdict(result)}

    work, info, state, pending = await find_translation(app, args.translation_number)
    if args.command == "translation":
        phase = state.phase
        if info.status not in (FlowStatus.RUNNING, FlowStatus.COMPLETED) and phase != "failed":
            phase = info.status.value
        elif info.status == FlowStatus.RUNNING and state.stop_requested:
            phase = "stopping"
        return {
            "translation_number": work.translation_number,
            "submission_number": work.document.submission_number,
            "account": work.document.account,
            "attempt": work.attempt,
            "run_id": info.run_id,
            "dex_status": info.status.value,
            **asdict(replace(state, phase=phase)),
            "pending_retry": pending,
        }

    if args.command == "stop":
        if info.status == FlowStatus.RUNNING:
            try:
                result = await locked_rpc(app, app.translation.stop_translation, work.job_flow_id)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                result = "already-finished"
        else:
            result = "already-finished"
        return {"translation_number": work.translation_number, "stop": result}

    if pending:
        return pending
    if info.status == FlowStatus.RUNNING or state.phase == "translated":
        raise ValueError("Retry is available after a translation fails or stops")
    retry = work.next_attempt()
    await start_submission(app, retry)
    return {
        "translation_number": work.translation_number,
        "attempt": retry.attempt,
        "retry_submission": retry.submission_flow_id,
    }


def bounded_text(value):
    if not value.strip() or len(value.encode("utf-8")) > 1024:
        raise argparse.ArgumentTypeError("expected 1–1024 bytes of nonblank text")
    return value


def main():
    parser = argparse.ArgumentParser(description="Translation service controller")
    parser.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker")
    submit = commands.add_parser("submit", help="submit a customer document")
    submit.add_argument("customer_id", type=bounded_text)
    submit.add_argument("document_name", type=bounded_text)
    submit.add_argument("target_language", type=bounded_text)
    commands.add_parser("accounts", help="show account intake, waiting and running counts")
    close = commands.add_parser("close", help="close an account's intake and drain it")
    close.add_argument("account", choices=ACCOUNTS)
    submission = commands.add_parser("submission", help="show submission admission state")
    submission.add_argument("submission_number")
    actions = {
        "translation": "show the latest attempt for a translation",
        "retry": "resubmit a failed or stopped translation",
        "stop": "request a stop for an active translation",
    }
    for command, help_text in actions.items():
        action = commands.add_parser(command, help=help_text)
        action.add_argument("translation_number")
    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING)

    async def dispatch():
        if args.command == "worker":
            await worker_main(args.dex_address)
        else:
            async with application(args.dex_address) as (app, _):
                result = await run_command(app, args)
                print(json.dumps(result, indent=2))

    try:
        asyncio.run(dispatch())
    except (FlowNotFoundError, ValueError, KeyError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

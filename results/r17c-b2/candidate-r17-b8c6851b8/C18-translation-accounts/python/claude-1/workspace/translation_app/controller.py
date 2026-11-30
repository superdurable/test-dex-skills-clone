"""Minimal controller: starts the application and exposes every user action and state read.

Library use:
    ctl = TranslationController(server_address)
    await ctl.start(run_worker=True)       # Worker + Client (the long-running process)
    number = await ctl.submit_document("cust-1", "contract.pdf", "de")
    await ctl.get_translation(number); await ctl.close_account_intake(account)
CLI (see `--help`): `run` keeps the Worker alive; the other commands are client-only.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, PullWorkerOptions,
    Registry, RpcLockConflictError, StopFlowOptions, StopType, WorkerOptions, open_blob_cache,
)

from . import config
from .account_flow import CLOSING, RUNNING, WAITING, VendorAccountFlow
from .job_flow import ERROR, REQUEST, STATE, VENDOR_JOB_ID, TranslationJobFlow, start_options
from .models import AccountStatus, TranslationRequest
from .services import Services, VendorClient

DEFAULT_SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


@dataclass(frozen=True)
class TranslationView:
    submission_number: str
    run_status: str          # running | completed | failed | canceled | terminated
    state: str               # queued | granted | translating | translated | failed
    account: str
    customer_id: str
    document_name: str
    target_language: str
    vendor_job_id: str
    error: str


class TranslationController:
    def __init__(self, server_address: str = DEFAULT_SERVER, cache_dir: str = ".dex-blob-cache") -> None:
        self.services = Services()
        self.job_flow = TranslationJobFlow(self.services)
        self.account_flow = VendorAccountFlow(self.services)
        self.services.job_flow = self.job_flow
        self.services.account_flow = self.account_flow
        self._registry = Registry([self.job_flow, self.account_flow], allow_async_handlers=True)
        self._server = server_address
        self._cache_dir = cache_dir
        self._cache = None
        self._worker: AsyncWorker | None = None
        self._worker_task: asyncio.Task | None = None
        self.client: AsyncClient | None = None

    # ---- lifecycle -------------------------------------------------------------------------
    async def start(self, run_worker: bool = True) -> None:
        Path(self._cache_dir).mkdir(parents=True, exist_ok=True)
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 28))
        self.client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=self._server))
        self.services.client = self.client
        if run_worker:
            self.services.vendor = VendorClient()
            self._worker = AsyncWorker(
                self._registry, self._cache,
                WorkerOptions(
                    server_address=self._server,
                    pull=PullWorkerOptions(
                        max_concurrent_tasks=int(os.environ.get("WORKER_MAX_TASKS", 128)),
                        reserved_rpc_tasks=int(os.environ.get("WORKER_RESERVED_RPC", 16)),
                    ),
                ),
            )
            self._worker_task = asyncio.create_task(self._worker.start())
            await self._worker.wait_pull_registered(timeout=60)

    async def stop(self) -> None:
        if self._worker is not None:
            await self._worker.close()
            if self._worker_task is not None:
                await self._worker_task
        if self.client is not None:
            await self.client.close()
        if self.services.vendor is not None:
            await self.services.vendor.close()
        if self._cache is not None:
            self._cache.close()

    # ---- user actions ----------------------------------------------------------------------
    async def submit_document(self, customer_id: str, document_name: str, target_language: str) -> str:
        """Returns the submission number at once; the document is never lost after this returns."""
        assert self.client is not None
        number = f"S-{uuid.uuid4().hex[:12]}"
        request = TranslationRequest(
            number, customer_id, document_name, target_language, config.account_for_customer(customer_id)
        )
        for attempt in range(5):
            try:
                await self.client.start_flow(
                    self.job_flow, number, request, start_options(request, request_id=number)
                )
                return number
            except FlowAlreadyStartedError:
                return number  # an earlier attempt of this same submission was accepted
            except DexServiceError:
                if attempt == 4:
                    raise
                await asyncio.sleep(0.5 * (attempt + 1))
        return number

    async def retry_translation(self, submission_number: str) -> str:
        """Start a new run of a failed, canceled or terminated translation. Returns the new run ID."""
        assert self.client is not None
        values = await self.client.get_attributes(submission_number, REQUEST)
        request = values.get(REQUEST)
        if request is None:
            raise LookupError(f"unknown translation {submission_number}")
        return await self.client.start_flow(
            self.job_flow, submission_number, request, start_options(request, request_id=uuid.uuid4().hex)
        )

    async def stop_translation(self, submission_number: str) -> bool:
        """Stop a translation by its number. False when it is not running."""
        assert self.client is not None
        try:
            await self.client.stop_flow(submission_number, StopFlowOptions(stop_type=StopType.CANCEL))
            return True
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return False

    async def close_account_intake(self, account: str) -> bool:
        """Close the account's current intake. False when the account is not open."""
        assert self.client is not None
        for attempt in range(6):
            try:
                return await self.client.invoke_rpc(self.account_flow.close_intake, account)
            except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
                return False
            except RpcLockConflictError:  # the account is busy admitting; try again
                await asyncio.sleep(1 + attempt)
        raise TimeoutError(f"account {account} stayed busy; try again")

    # ---- state reads -----------------------------------------------------------------------
    async def get_translation(self, submission_number: str) -> TranslationView | None:
        assert self.client is not None
        try:
            info = await self.client.describe_flow(submission_number)
        except FlowNotFoundError:
            return None
        v = await self.client.get_attributes(
            submission_number, REQUEST, STATE, VENDOR_JOB_ID, ERROR, run_id=info.run_id
        )
        req = v.get(REQUEST)
        return TranslationView(
            submission_number, info.status.value, v.get(STATE, ""),
            req.account if req else "", req.customer_id if req else "",
            req.document_name if req else "", req.target_language if req else "",
            v.get(VENDOR_JOB_ID, ""), v.get(ERROR, ""),
        )

    async def account_status(self, account: str) -> AccountStatus:
        assert self.client is not None
        try:
            info = await self.client.describe_flow(account)
        except FlowNotFoundError:
            return AccountStatus(account, "shut_down", 0, 0)
        if info.status is not FlowStatus.RUNNING:
            return AccountStatus(account, "shut_down", 0, 0)
        v = await self.client.get_attributes(account, CLOSING, WAITING, RUNNING, run_id=info.run_id)
        return AccountStatus(
            account, "closing" if v.get(CLOSING, False) else "open", v.get(WAITING, 0), v.get(RUNNING, 0)
        )

    async def all_account_status(self) -> list[AccountStatus]:
        return list(await asyncio.gather(*(self.account_status(a) for a in config.account_names())))


def main() -> None:
    parser = argparse.ArgumentParser(prog="translation-ctl")
    parser.add_argument("--server", default=DEFAULT_SERVER, help="Dex server address host:port")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("run", help="start Worker + Client and keep running")
    p = sub.add_parser("submit"); p.add_argument("customer_id"); p.add_argument("document_name"); p.add_argument("target_language")
    for name in ("status", "retry", "stop"):
        p = sub.add_parser(name); p.add_argument("submission_number")
    p = sub.add_parser("close-account"); p.add_argument("account")
    sub.add_parser("accounts")
    args = parser.parse_args()

    async def go() -> None:
        ctl = TranslationController(args.server)
        await ctl.start(run_worker=args.cmd == "run")
        try:
            if args.cmd == "run":
                print("running; Ctrl-C to stop", flush=True)
                await asyncio.Event().wait()
            elif args.cmd == "submit":
                print(await ctl.submit_document(args.customer_id, args.document_name, args.target_language))
            elif args.cmd == "status":
                print(json.dumps(asdict(v) if (v := await ctl.get_translation(args.submission_number)) else None))
            elif args.cmd == "retry":
                print(await ctl.retry_translation(args.submission_number))
            elif args.cmd == "stop":
                print(await ctl.stop_translation(args.submission_number))
            elif args.cmd == "close-account":
                print(await ctl.close_account_intake(args.account))
            elif args.cmd == "accounts":
                print(json.dumps([asdict(s) for s in await ctl.all_account_status()], indent=1))
        finally:
            await ctl.stop()

    try:
        asyncio.run(go())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

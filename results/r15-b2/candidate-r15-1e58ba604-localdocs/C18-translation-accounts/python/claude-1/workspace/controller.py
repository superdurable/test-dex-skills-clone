"""Minimal controller: starts the application (Worker + Client), triggers every user
action and reads state.

  python controller.py serve                         run the Worker until interrupted
  python controller.py submit CUSTOMER DOC LANG      -> prints the submission number
  python controller.py close-account ACCOUNT
  python controller.py stats                         waiting/running per account
  python controller.py submission NUMBER             status of a submission and its job

Environment: DEX_SERVER_ADDRESS (default localhost:8801), DEX_TEST_SERVICES_URL.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, PullWorkerOptions, Registry,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

import translation_app as app


class Controller:
    def __init__(self, server_address: str | None = None, vendor_url: str | None = None,
                 cache_dir: str = ".dex-blob-cache") -> None:
        self.server = server_address or os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
        self.vendor_url = vendor_url or os.environ["DEX_TEST_SERVICES_URL"]
        self.cache_dir = cache_dir
        self.services, flows = app.build_flows(self.vendor_url)
        self.registry = Registry(flows, allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 30))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.server))
        self.services.client = self.client
        self.worker: AsyncWorker | None = None
        self._task: asyncio.Task | None = None

    # -- lifecycle
    async def start(self) -> None:
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=self.server, pull=PullWorkerOptions(max_concurrent_tasks=200)))
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        if self.worker:
            await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()

    # -- user actions
    async def submit_document(self, customer_id: str, document_name: str, target_language: str) -> str:
        number = f"S-{uuid.uuid4().hex[:12]}"
        req = app.DocRequest(number, customer_id, document_name, target_language,
                             app.account_for_customer(customer_id))
        await self.client.start_flow(
            self.services.submission_flow, number, req,  # type: ignore[attr-defined]
            StartFlowOptions(request_id=number, ignore_already_started=True))
        return number

    async def close_account(self, account: str) -> str:
        try:
            return await self.client.invoke_rpc(
                self.services.account_flow.close_intake, app.account_flow_id(account), None)
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            return "already-closed"

    # -- reads
    async def account_stats(self, account: str) -> dict:
        fid = app.account_flow_id(account)
        try:
            info = await self.client.describe_flow(fid)
        except FlowNotFoundError:
            return {"account": account, "state": "closed", "waiting": 0, "running": 0}
        if info.status is not FlowStatus.RUNNING:
            return {"account": account, "state": "closed", "waiting": 0, "running": 0}
        st = (await self.client.get_attributes(fid, app.STATE)).get(app.STATE, app.AccountState())
        return {"account": account, "state": "closing" if st.closing else "open",
                "waiting": st.waiting, "running": st.running}

    async def all_stats(self) -> list[dict]:
        return [await self.account_stats(a) for a in app.ACCOUNT_NAMES]

    async def submission_status(self, number: str) -> dict:
        out: dict = {"submission_number": number}
        try:
            v = await self.client.get_attributes(number, app.SUBMISSION_STATUS)
            out["status"] = v.get(app.SUBMISSION_STATUS, "")
        except FlowNotFoundError:
            return {**out, "status": "unknown"}
        tn = app.translation_number(number)
        out["translation_number"] = tn
        try:
            info = await self.client.describe_flow(tn)
            out["translation_status"] = info.status.value
            r = (await self.client.get_attributes(tn, app.JOB_RESULT)).get(app.JOB_RESULT)
            if r:
                out["vendor_job_id"] = r.vendor_job_id
        except FlowNotFoundError:
            out["translation_status"] = "not-started"
        return out


async def _main(argv: list[str]) -> None:
    c = Controller()
    cmd = argv[0] if argv else "serve"
    if cmd == "serve":
        await c.start()
        print("worker running", flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            await c.stop()
        return
    try:
        if cmd == "submit":
            print(await c.submit_document(*argv[1:4]))
        elif cmd == "close-account":
            print(await c.close_account(argv[1]))
        elif cmd == "stats":
            print(json.dumps(await c.all_stats(), indent=1))
        elif cmd == "submission":
            print(json.dumps(await c.submission_status(argv[1]), indent=1))
        else:
            print(__doc__)
    finally:
        await c.client.close()
        c.cache.close()


if __name__ == "__main__":
    asyncio.run(_main(sys.argv[1:]))

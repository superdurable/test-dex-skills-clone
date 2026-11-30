"""Minimal controller: starts the process, triggers every user action, reads state.

Library use:   async with TranslationApp() as app: await app.submit_document(...)
CLI use:       python -m translation_app.controller run          (long-running worker)
               python -m translation_app.controller submit CUSTOMER DOCUMENT LANG
               python -m translation_app.controller close ACCOUNT_INDEX
               python -m translation_app.controller accounts
               python -m translation_app.controller translation NUMBER
               python -m translation_app.controller retry NUMBER
               python -m translation_app.controller stop NUMBER
"""
import asyncio
import json
import sys
import uuid
from dataclasses import asdict

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, Registry, RpcLockConflictError, StartFlowOptions,
    StopFlowOptions, StopType, WorkerOptions, open_blob_cache,
)

from . import config
from .flows import (
    ADMISSION, JOB_DOC, JOB_STATUS, JOB_VENDOR_ID, RT, SubmissionFlow, TranslationJobFlow,
    VendorAccountFlow,
)
from .models import Admission, Document, SubmissionInput

_GONE = (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError)


class TranslationApp:
    def __init__(self, server_address: str | None = None, run_worker: bool = True,
                 blob_dir: str = ".dex-blob-cache") -> None:
        self.server = server_address or config.DEX_SERVER
        self.run_worker = run_worker
        self.blob_dir = blob_dir
        self.job_flow = TranslationJobFlow()
        self.account_flow = VendorAccountFlow()
        self.submission_flow = SubmissionFlow()
        self._worker: AsyncWorker | None = None
        self._worker_task: asyncio.Task | None = None

    # -- lifecycle -------------------------------------------------------
    async def start(self) -> None:
        self.cache = open_blob_cache(BlobCacheConfig(self.blob_dir, 1 << 28))
        self.registry = Registry(
            [self.job_flow, self.account_flow, self.submission_flow], allow_async_handlers=True
        )
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.server))
        RT.client, RT.job_flow = self.client, self.job_flow
        RT.account_flow, RT.submission_flow = self.account_flow, self.submission_flow
        if self.run_worker:
            self._worker = AsyncWorker(
                self.registry, self.cache,
                WorkerOptions(
                    server_address=self.server,
                    # running vendor calls (up to 100) hold a slot for hours; leave room for the rest
                    pull=PullWorkerOptions(max_concurrent_tasks=256, reserved_rpc_tasks=16),
                ),
            )
            self._worker_task = asyncio.create_task(self._worker.start())
            await self._worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        if self._worker is not None:
            await self._worker.close()
            await self._worker_task
        await self.client.close()
        self.cache.close()

    async def __aenter__(self) -> "TranslationApp":
        await self.start()
        return self

    async def __aexit__(self, *exc) -> None:
        await self.stop()

    # -- user actions ----------------------------------------------------
    async def submit_document(self, customer_id: str, document_name: str, target_language: str) -> str:
        """Returns the submission number at once; the document is held durably until accepted."""
        idx = config.account_index(customer_id)
        number = f"T-{idx}-{uuid.uuid4().hex[:16]}"
        doc = Document(number, customer_id, document_name, target_language, idx)
        await self.client.start_flow(
            self.submission_flow, config.submission_flow_id(number), SubmissionInput(doc),
            StartFlowOptions(request_id=f"submit-{number}", ignore_already_started=True),
        )
        return number

    async def close_account(self, account_index: int) -> bool:
        """Close the account's current intake. False when it is not open."""
        try:
            return bool(await self._rpc_retry(
                self.account_flow.close_intake, config.account_flow_id(account_index), None))
        except _GONE:
            return False

    async def retry_translation(self, number: str) -> bool:
        """Offer a failed/stopped translation to its account again."""
        info = await self.client.describe_flow(number)
        if info.status == FlowStatus.RUNNING or info.status == FlowStatus.COMPLETED:
            return False
        vals = await self.client.get_attributes(number, JOB_DOC)
        doc = vals.get(JOB_DOC)
        if doc is None:
            return False
        gen = f"retry-{uuid.uuid4().hex[:8]}"
        from dataclasses import replace
        again = replace(doc, generation=gen)
        await self.client.start_flow(
            self.submission_flow, config.submission_flow_id(number), SubmissionInput(again),
            StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                             request_id=f"retry-{number}-{gen}", ignore_already_started=True),
        )
        return True

    async def stop_translation(self, number: str) -> dict:
        """Stop by translation number wherever the document currently is."""
        out = {"submission_stopped": False, "removed_from_waiting": False, "job_stopped": False}
        try:
            await self.client.stop_flow(config.submission_flow_id(number), StopFlowOptions(StopType.CANCEL))
            out["submission_stopped"] = True
        except _GONE:
            pass
        try:
            idx = int(number.split("-")[1])
            out["removed_from_waiting"] = bool(await self._rpc_retry(
                self.account_flow.cancel_waiting, config.account_flow_id(idx), number))
        except (_GONE, ValueError, IndexError):
            pass
        try:
            await self.client.stop_flow(number, StopFlowOptions(StopType.CANCEL))
            out["job_stopped"] = True
        except _GONE:
            pass
        return out

    # -- state -----------------------------------------------------------
    async def account_status(self, account_index: int) -> dict:
        fid = config.account_flow_id(account_index)
        base = {"account": config.account_name(account_index), "state": "idle",
                "waiting": 0, "translating": 0}
        try:
            info = await self.client.describe_flow(fid)
        except _GONE:
            return base
        if info.status != FlowStatus.RUNNING:
            return {**base, "state": "shut_down"}
        st = (await self.client.get_attributes(fid, ADMISSION)).get(ADMISSION) or Admission()
        return {**base, "state": "closing" if st.closed else "open",
                "waiting": st.waiting, "translating": st.active}

    async def all_accounts(self) -> list[dict]:
        return [await self.account_status(i) for i in range(config.ACCOUNT_COUNT)]

    async def get_translation(self, number: str) -> dict:
        try:
            info = await self.client.describe_flow(number)
            vals = await self.client.get_attributes(number, JOB_STATUS, JOB_VENDOR_ID)
            return {"number": number, "state": info.status.value,
                    "detail": vals.get(JOB_STATUS, ""), "vendor_job_id": vals.get(JOB_VENDOR_ID, "")}
        except FlowNotFoundError:
            pass
        try:
            info = await self.client.describe_flow(config.submission_flow_id(number))
        except FlowNotFoundError:
            return {"number": number, "state": "unknown"}
        if info.status == FlowStatus.RUNNING:
            return {"number": number, "state": "offering"}
        return {"number": number, "state": "waiting_in_account"}

    async def wait_translation(self, number: str, timeout_s: float = 60) -> dict:
        from datetime import timedelta
        await self.client.wait_for_flow(number, timedelta(seconds=timeout_s))
        return await self.get_translation(number)

    async def _rpc_retry(self, method, flow_id, arg):
        for _ in range(20):
            try:
                return await self.client.invoke_rpc(method, flow_id, arg)
            except RpcLockConflictError:
                await asyncio.sleep(0.25)
        raise RpcLockConflictError("account busy")


async def _main(argv: list[str]) -> None:
    cmd = argv[0] if argv else "run"
    if cmd == "run":
        async with TranslationApp():
            print("translation app running", flush=True)
            await asyncio.Event().wait()
        return
    async with TranslationApp(run_worker=False, blob_dir=".dex-blob-cache-cli") as app:
        if cmd == "submit":
            print(await app.submit_document(argv[1], argv[2], argv[3]))
        elif cmd == "close":
            print(json.dumps(await app.close_account(int(argv[1]))))
        elif cmd == "accounts":
            print(json.dumps(await app.all_accounts(), indent=1))
        elif cmd == "translation":
            print(json.dumps(await app.get_translation(argv[1])))
        elif cmd == "retry":
            print(json.dumps(await app.retry_translation(argv[1])))
        elif cmd == "stop":
            print(json.dumps(await app.stop_translation(argv[1])))
        else:
            sys.exit(__doc__)


if __name__ == "__main__":
    asyncio.run(_main(sys.argv[1:]))

import asyncio
import os
import random
import signal
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypeVar
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, AttributeValues, BlobCache, BlobCacheConfig, ClientOptions,
    FlowAlreadyStartedError, FlowClosingError, FlowInfo, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, RPCInvokeOptions, Registry, RpcLockConflictError,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .delivery import ADMITTED, DELIVERY, DocumentDeliveryFlow
from .intake import STATE, AccountIntakeFlow, TrackedTranslation
from .models import (
    ACCOUNTS, AccountState, AccountView, DEX_CALL_SECONDS, Delivery, Document,
    account_flow_id, customer_account,
)
from .translation import JOB, RESULT, SETTLED, STOP, TranslationFlow


T = TypeVar("T")


async def with_lock_retry(call: Callable[[], Awaitable[T]]) -> T:
    for attempt in range(8):
        try:
            return await call()
        except RpcLockConflictError:
            if attempt == 7:
                raise
            await asyncio.sleep(random.uniform(0.02, min(0.7, 0.04 * 2**attempt)))
    raise AssertionError("unreachable")


class TranslationService:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.delivery = DocumentDeliveryFlow(self.offer)
        self.translation = TranslationFlow(http)
        self.account = AccountIntakeFlow(self.start_translation, self.inspect_translation)
        self.registry = Registry(
            [self.delivery, self.translation, self.account], allow_async_handlers=True
        )
        self.client: AsyncClient

    async def ensure_account(self, account: str) -> None:
        flow_id = account_flow_id(account)
        options = StartFlowOptions(
            request_id=flow_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(STATE, AccountState())
        await self.client.start_flow(self.account, flow_id, None, options)

    async def offer(self, delivery: Delivery, request_id: str) -> str:
        async with asyncio.timeout(DEX_CALL_SECONDS):
            return await with_lock_retry(lambda: self.client.invoke_rpc(
                self.account.offer_document, account_flow_id(delivery.document.account), delivery,
                options=RPCInvokeOptions(request_id=request_id),
            ))

    async def start_translation(self, delivery: Delivery) -> str:
        # This durable receipt survives an outage longer than the account's RPC
        # deduplication window, even if the delivery did not get its offer reply.
        try:
            await self.client.invoke_rpc(
                self.delivery.acknowledge_admission, delivery.delivery_id,
                options=RPCInvokeOptions(request_id=f"ack:{delivery.delivery_id}"),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
            pass

        number = delivery.document.translation_number
        if delivery.previous_run_id:
            try:
                latest = await self.client.describe_flow(number)
            except FlowNotFoundError:
                latest = None
            if latest and latest.run_id != delivery.previous_run_id:
                job = (await self.client.get_attributes(number, JOB)).get(JOB)
                return latest.run_id if job == delivery else ""

        reuse = IdReusePolicy.DISALLOW
        if delivery.previous_run_id:
            reuse = IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED
        options = StartFlowOptions(
            request_id=delivery.delivery_id,
            ignore_already_started=True,
            id_reuse_policy=reuse,
        ).with_attribute(JOB, delivery)
        try:
            return await self.client.start_flow(self.translation, number, delivery, options)
        except FlowAlreadyStartedError:
            latest = await self.client.describe_flow(number)
            job = (await self.client.get_attributes(number, JOB)).get(JOB)
            return latest.run_id if job == delivery else ""

    async def inspect_translation(self, tracked: TrackedTranslation) -> tuple[FlowStatus | None, bool]:
        number = tracked.delivery.document.translation_number
        try:
            latest = await self.client.describe_flow(number)
            # Intake prohibits a new attempt for this number until this slot is released.
            if latest.run_id != tracked.run_id:
                return None, False
            if latest.status == FlowStatus.RUNNING:
                return latest.status, False
            state = await self.client.get_attributes(number, JOB, SETTLED)
            return latest.status, state.get(JOB) == tracked.delivery and bool(state.get(SETTLED))
        except FlowNotFoundError:
            return None, False

    async def start_delivery(self, delivery: Delivery) -> str:
        options = StartFlowOptions(
            request_id=delivery.delivery_id, ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(DELIVERY, delivery)
        return await self.client.start_flow(self.delivery, delivery.delivery_id, delivery, options)

    async def submit(self, customer: str, name: str, language: str) -> dict[str, str]:
        for label, value in (("customer ID", customer), ("document name", name),
                             ("target language", language)):
            if not value.strip() or len(value.encode("utf-8")) > 4096:
                raise ValueError(f"{label} must contain 1 to 4096 UTF-8 bytes and some non-space text")
        token = uuid4().hex
        document = Document(f"S-{token}", f"T-{token}", customer_account(customer), customer,
                            name, language)
        await self.start_delivery(Delivery(document.submission_number, document))
        return {
            "submission_number": document.submission_number,
            "translation_number": document.translation_number,
            "account": document.account,
        }

    async def submission_status(self, number: str) -> dict:
        state = await self.client.get_attributes(number, DELIVERY, ADMITTED)
        delivery = state.get(DELIVERY)
        if delivery is None or delivery.document.submission_number != number:
            raise ValueError("Unknown submission number")
        return {
            "submission_number": number,
            "translation_number": delivery.document.translation_number,
            "account": delivery.document.account,
            "status": "admitted" if state.get(ADMITTED) else "awaiting_admission",
        }

    async def account_status(self, account: str) -> AccountView:
        values = await self.client.get_attributes(account_flow_id(account), STATE)
        state = values[STATE]
        return AccountView(account, state.intake, len(state.waiting), len(state.running))

    async def close_intake(self, account: str) -> AccountView:
        options = RPCInvokeOptions(request_id=f"close:{uuid4().hex}")
        return await with_lock_retry(lambda: self.client.invoke_rpc(
            self.account.close_intake, account_flow_id(account), options=options,
        ))

    async def translation_status(self, number: str) -> dict:
        try:
            job, run, state = await self.read_translation(number)
        except FlowNotFoundError:
            if not number.startswith("T-"):
                raise
            submission = await self.submission_status(f"S-{number[2:]}")
            return {
                "translation_number": number, "run_id": None,
                "status": "waiting_to_start" if submission["status"] == "admitted"
                else "awaiting_admission",
                "submission_number": submission["submission_number"],
                "account": submission["account"], "result": None,
            }
        result = state.get(RESULT)
        if result is not None:
            status = result.status
        elif run.status == FlowStatus.RUNNING and state.get(STOP):
            status = "stopping"
        else:
            status = run.status.value
        return {
            "translation_number": number, "run_id": run.run_id, "status": status,
            "submission_number": job.document.submission_number,
            "account": job.document.account,
            "result": result,
        }

    async def read_translation(self, number: str) -> tuple[Delivery, FlowInfo, AttributeValues]:
        # The released Client reads latest-run attributes. Verify that the run
        # stayed current across the attribute read before returning the snapshot.
        while True:
            run = await self.client.describe_flow(number)
            state = await self.client.get_attributes(number, JOB, STOP, RESULT)
            after = await self.client.describe_flow(number)
            if run.run_id == after.run_id and run.status == after.status:
                job = state.get(JOB)
                if job is None or job.document.translation_number != number:
                    raise ValueError("Unknown translation number")
                return job, run, state

    async def stop_translation(self, number: str) -> str:
        job, run, _ = await self.read_translation(number)
        if run.status != FlowStatus.RUNNING:
            return "already_finished"
        options = RPCInvokeOptions(request_id=f"stop:{job.delivery_id}")
        try:
            return await with_lock_retry(lambda: self.client.invoke_rpc(
                self.translation.request_stop, number, job.delivery_id, options=options,
            ))
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            return "already_finished"

    async def retry_translation(self, number: str) -> str:
        job, run, _ = await self.read_translation(number)
        if run.status not in (FlowStatus.FAILED, FlowStatus.CANCELED, FlowStatus.TERMINATED):
            raise ValueError("Retry requires a failed, canceled, or stopped translation")
        retry = Delivery(f"retry-{run.run_id}", job.document, run.run_id)
        await self.start_delivery(retry)
        return retry.delivery_id


@asynccontextmanager
async def open_application(address: str, vendor_url: str) -> AsyncIterator[tuple[TranslationService, BlobCache]]:
    scratch = Path(".local")
    scratch.mkdir(exist_ok=True)
    async with httpx.AsyncClient(
        base_url=vendor_url,
        timeout=httpx.Timeout(10, read=6 * 60 * 60 + 120),
        limits=httpx.Limits(max_connections=110, max_keepalive_connections=25),
        trust_env=False,
    ) as http:
        app = TranslationService(http)
        with TemporaryDirectory(prefix="blob-cache-", dir=scratch) as cache_path:
            cache = open_blob_cache(BlobCacheConfig(cache_path, 128 * 1024 * 1024))
            try:
                app.client = AsyncClient(app.registry, cache, ClientOptions(server_address=address))
                try:
                    yield app, cache
                finally:
                    await app.client.close()
            finally:
                cache.close()


async def serve_worker(address: str, vendor_url: str) -> None:
    async with open_application(address, vendor_url) as (app, cache):
        worker = AsyncWorker(app.registry, cache, WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=128, min_open_slots=16, reserved_rpc_tasks=8,
                stop_drain_timeout=timedelta(seconds=3),
                stop_on_permanent_stream_rejection=True,
            ),
        ))
        loop = asyncio.get_running_loop()
        stop = asyncio.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop.set)

        serving = asyncio.create_task(worker.start())
        stopping = asyncio.create_task(stop.wait())
        try:
            async with asyncio.timeout(45):
                await worker.wait_pull_registered(timeout=30)
                await asyncio.gather(*(app.ensure_account(account) for account in ACCOUNTS))
            print(f"Translation worker ready (PID {os.getpid()})", flush=True)
            done, _ = await asyncio.wait((serving, stopping), return_when=asyncio.FIRST_COMPLETED)
            if serving in done:
                await serving
        finally:
            stopping.cancel()
            await worker.close()
            await serving
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.remove_signal_handler(sig)

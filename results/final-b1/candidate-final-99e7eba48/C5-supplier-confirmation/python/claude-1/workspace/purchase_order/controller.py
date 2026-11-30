"""Minimal controller: starts the process, triggers every user action, reads state."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry,
    StartFlowOptions, StepExecutionId, TimerId, WorkerOptions, open_blob_cache,
)

from .flow import (
    AWAITING, DECIDED_BY, FULFILMENT_REFERENCE, OUTCOME, OUTCOME_NOTE, TIMER_ID,
    Answer, AnswerAccepted, PurchaseOrderFlow, PurchaseOrderRequest,
)


@dataclass(frozen=True)
class PurchaseOrderState:
    outcome: str  # awaiting | confirmed | declined | cancelled
    note: str
    decided_by: str
    fulfilment_reference: str


class PurchaseOrderController:
    def __init__(self, server_address: str = "127.0.0.1:8801", cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = PurchaseOrderFlow()
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self._registry = Registry([self.flow], allow_async_handlers=True)
        self._worker = AsyncWorker(self._registry, self._cache, WorkerOptions(server_address=server_address))
        self.client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task = None

    async def open(self) -> None:
        import asyncio
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task:
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # --- user actions -------------------------------------------------
    async def place_purchase_order(self, purchase_order_id: str, supplier_id: str, description: str = "") -> None:
        """The purchase order id is the Flow id."""
        await self.client.start_flow(
            self.flow, purchase_order_id,
            PurchaseOrderRequest(purchase_order_id, supplier_id, description),
            StartFlowOptions().with_attribute(OUTCOME, AWAITING),
        )

    async def confirm(self, purchase_order_id: str, note: str = "") -> AnswerAccepted:
        return await self.client.invoke_rpc(self.flow.confirm_purchase_order, purchase_order_id, Answer(note))

    async def decline(self, purchase_order_id: str, note: str = "") -> AnswerAccepted:
        return await self.client.invoke_rpc(self.flow.decline_purchase_order, purchase_order_id, Answer(note))

    async def cancel(self, purchase_order_id: str, note: str = "") -> AnswerAccepted:
        """Buyer cancellation of a purchase order still awaiting an answer."""
        return await self.client.invoke_rpc(self.flow.cancel_purchase_order, purchase_order_id, Answer(note))

    # --- reads ----------------------------------------------------------
    async def get_state(self, purchase_order_id: str) -> PurchaseOrderState:
        v = await self.client.get_attributes(
            purchase_order_id, OUTCOME, OUTCOME_NOTE, DECIDED_BY, FULFILMENT_REFERENCE)
        return PurchaseOrderState(
            v.get(OUTCOME, AWAITING) or AWAITING, v.get(OUTCOME_NOTE, "") or "",
            v.get(DECIDED_BY, "") or "", v.get(FULFILMENT_REFERENCE, "") or "")

    async def wait_until_closed(self, purchase_order_id: str, timeout: timedelta = timedelta(seconds=30)):
        return await self.client.wait_for_flow(purchase_order_id, timeout)

    # --- test/demo hook: fire the real 48h Timer without shortening it ----
    async def expire_answer_deadline(self, purchase_order_id: str, attempts: int = 50) -> None:
        """Skip the real 48h Timer. Retries briefly until the wait is registered."""
        import asyncio
        from dex.runtime_errors import DexServiceError
        for attempt in range(attempts):
            try:
                await self.client.skip_timer(
                    purchase_order_id, StepExecutionId("AwaitSupplierAnswer"),
                    TimerId.by_condition_id(TIMER_ID))
                return
            except DexServiceError:
                if attempt == attempts - 1:
                    raise
                await asyncio.sleep(0.1)

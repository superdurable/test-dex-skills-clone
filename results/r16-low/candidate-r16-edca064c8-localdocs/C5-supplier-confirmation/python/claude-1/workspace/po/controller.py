"""Minimal controller: start a PO, send every user action, read state.

CLI: python -m po.controller start|confirm|decline|cancel|state|wait PO_NUMBER [note]
"""
import asyncio
import os
import sys
from datetime import timedelta

from dex import (
    AsyncClient, DexServiceError, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, Registry, StepExecutionId, TimerId, RpcLockConflictError, StartFlowOptions, open_blob_cache,
)

from po.flow import (
    DEADLINE_TIMER_ID,
    FULFILMENT_NUMBER, FULFILMENT_STATUS, NOTE, OUTCOME, PO_NUMBER, PURCHASE_ORDER_FLOW,
    REASON, Answer, PoView, PurchaseOrderRequest, RpcReply,
)

FLOW_PREFIX = "purchase-order-"


def flow_id(po_number: str) -> str:
    return FLOW_PREFIX + po_number


class PurchaseOrderController:
    def __init__(self, server_address: str | None = None, blob_dir: str = ".dex-blob-cache-client") -> None:
        address = server_address or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
        self._cache = open_blob_cache(BlobCacheConfig(blob_dir, 1 << 28))
        registry = Registry([PURCHASE_ORDER_FLOW], allow_async_handlers=True)
        self._client = AsyncClient(registry, self._cache, ClientOptions(server_address=address))

    async def close(self) -> None:
        await self._client.close()
        self._cache.close()

    async def start(self, po_number: str) -> str:
        """Place the PO with the supplier; idempotent per PO number. Returns the run ID."""
        opts = (
            StartFlowOptions(
                request_id=f"start-{po_number}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ).with_attribute(PO_NUMBER, po_number)
        )
        return await self._client.start_flow(
            PURCHASE_ORDER_FLOW, flow_id(po_number), PurchaseOrderRequest(po_number), opts
        )

    async def _answer(self, rpc, po_number: str, note: str) -> RpcReply:
        fid = flow_id(po_number)
        request_id = None
        delay = 0.05
        for _ in range(12):
            try:
                return await self._client.invoke_rpc(rpc, fid, Answer(note))
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 1.0)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                # Flow already closed: the answer came too late; report the final outcome.
                view = await self.get_state(po_number)
                return RpcReply(False, view.outcome if view.outcome != "PENDING" else "")
        raise TimeoutError("purchase order is busy; retry")

    async def confirm(self, po_number: str, note: str = "") -> RpcReply:
        return await self._answer(PURCHASE_ORDER_FLOW.confirm_purchase_order, po_number, note)

    async def decline(self, po_number: str, note: str = "") -> RpcReply:
        return await self._answer(PURCHASE_ORDER_FLOW.decline_purchase_order, po_number, note)

    async def cancel(self, po_number: str, note: str = "") -> RpcReply:
        """Buyer cancels a PO that is still waiting for an answer."""
        return await self._answer(PURCHASE_ORDER_FLOW.cancel_purchase_order, po_number, note)

    async def get_state(self, po_number: str) -> PoView:
        """Readable by suppliers and buyers also after the PO is closed."""
        try:
            v = await self._client.get_attributes(
                flow_id(po_number), OUTCOME, REASON, NOTE, FULFILMENT_STATUS, FULFILMENT_NUMBER
            )
        except FlowNotFoundError:
            raise KeyError(f"unknown purchase order {po_number}") from None
        return PoView(
            po_number,
            v.get(OUTCOME) or "PENDING",
            v.get(REASON) or "",
            v.get(NOTE) or "",
            v.get(FULFILMENT_STATUS) or ("PENDING" if not v.get(OUTCOME) else "NOT_APPLICABLE"),
            v.get(FULFILMENT_NUMBER) or "",
        )

    async def wait_closed(self, po_number: str, timeout: float = 60) -> PoView:
        await self._client.wait_for_flow(flow_id(po_number), timedelta(seconds=timeout))
        return await self.get_state(po_number)

    async def skip_deadline_timer(self, po_number: str) -> None:
        """Test/ops aid: make the 48h timer fire now (the real wait is still 48h)."""
        for attempt in range(20):  # the timer exists only once the first wait has committed
            try:
                await self._client.skip_timer(
                    flow_id(po_number), StepExecutionId("AwaitSupplierAnswer"), TimerId(DEADLINE_TIMER_ID)
                )
                return
            except DexServiceError:
                if attempt == 19:
                    raise
                await asyncio.sleep(0.25)


async def _main(argv: list[str]) -> None:
    cmd, po = argv[0], argv[1]
    note = argv[2] if len(argv) > 2 else ""
    c = PurchaseOrderController()
    try:
        if cmd == "start":
            print(await c.start(po))
        elif cmd == "confirm":
            print(await c.confirm(po, note))
        elif cmd == "decline":
            print(await c.decline(po, note))
        elif cmd == "cancel":
            print(await c.cancel(po, note))
        elif cmd == "state":
            print(await c.get_state(po))
        elif cmd == "skip-timer":
            await c.skip_deadline_timer(po)
        elif cmd == "wait":
            print(await c.wait_closed(po))
        else:
            raise SystemExit(__doc__)
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(_main(sys.argv[1:]))

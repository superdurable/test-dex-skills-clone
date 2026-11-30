"""Minimal controller: runs Worker + Client; starts a PO, triggers every user action, reads state."""
import asyncio
import os
import tempfile
from dataclasses import asdict

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowClosingError,
    FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError, PullWorkerOptions, Registry,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import AWAITING, FULFILMENT, NOTE, REASON, STATUS, PurchaseOrder, PurchaseOrderFlow

FLOW = PurchaseOrderFlow()


def flow_id(po: str) -> str:
    return f"purchase-order-{po}"


class Controller:
    def __init__(self, server_address: str | None = None) -> None:
        self.server_address = server_address or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")

    async def __aenter__(self) -> "Controller":
        self.cache = open_blob_cache(BlobCacheConfig(tempfile.mkdtemp(prefix="po-blob-"), 1 << 28))
        registry = Registry([FLOW], allow_async_handlers=True)
        self.worker = AsyncWorker(registry, self.cache, WorkerOptions(
            server_address=self.server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=self.server_address))
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def __aexit__(self, *exc) -> None:
        await self.worker.close()
        await self._task
        await self.client.close()
        self.cache.close()

    async def place(self, po: str) -> str:
        """Place a purchase order (starts its Flow); repeating the call is harmless."""
        opts = StartFlowOptions(request_id=f"place-{po}", ignore_already_started=True,
                                id_reuse_policy=IdReusePolicy.DISALLOW).with_attribute(STATUS, AWAITING)
        return await self.client.start_flow(FLOW, flow_id(po), PurchaseOrder(po), opts)

    async def _act(self, po: str, rpc, note: str) -> dict:
        try:
            for attempt in range(8):  # concurrent answers queue on the status lock; retry on conflict
                try:
                    return asdict(await self.client.invoke_rpc(rpc, flow_id(po), note))
                except RpcLockConflictError:
                    await asyncio.sleep(0.05 * (attempt + 1))
            return asdict(await self.client.invoke_rpc(rpc, flow_id(po), note))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            state = await self.state(po)  # closed: outcome is final and unchanged
            return {"accepted": False, "status": state["status"], "note": "already decided"}

    async def confirm(self, po: str, note: str = "") -> dict:
        return await self._act(po, FLOW.confirm, note)

    async def decline(self, po: str, note: str = "") -> dict:
        return await self._act(po, FLOW.decline, note)

    async def cancel(self, po: str, note: str = "") -> dict:
        """Buyer cancels a PO still waiting for an answer."""
        return await self._act(po, FLOW.cancel, note)

    async def state(self, po: str) -> dict:
        v = await self.client.get_attributes(flow_id(po), STATUS, NOTE, REASON, FULFILMENT)
        return {"purchase_order_number": po, "status": v.get(STATUS) or AWAITING,
                "note": v.get(NOTE) or "", "decided_by": v.get(REASON) or "",
                "fulfilment_number": v.get(FULFILMENT) or ""}

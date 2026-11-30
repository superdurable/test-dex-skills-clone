"""Minimal controller: starts the process, triggers every user action, reads its state."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowNotFoundError,
    IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .flow import REASON, REVERSAL, STAGE, STATUS, StockTransferFlow, TransferRequest
from .warehouse import WarehouseApi


@dataclass(frozen=True)
class TransferState:
    status: str   # in_progress | completed | refused | failed
    stage: str
    reason: str
    reversal: str


class TransferController:
    def __init__(self, server_address: str, warehouse: WarehouseApi | None = None,
                 cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = StockTransferFlow(warehouse or WarehouseApi())
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(registry, self.cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task | None = None

    async def open(self) -> None:
        self._worker_task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self.worker.close()
        if self._worker_task:
            await self._worker_task
        await self.client.close()
        self.cache.close()

    # --- user action: request a transfer (the only one) -------------------------
    async def start_transfer(self, request: TransferRequest) -> str:
        """Idempotent: the transfer id is the Flow id and the request id."""
        return await self.client.start_flow(
            self.flow, request.transfer_id, request,
            StartFlowOptions(request_id=f"start-{request.transfer_id}",
                             ignore_already_started=True,
                             id_reuse_policy=IdReusePolicy.DISALLOW))

    # --- read state at any time --------------------------------------------------
    async def get_transfer_state(self, transfer_id: str) -> TransferState | None:
        try:
            v = await self.client.get_attributes(transfer_id, STATUS, STAGE, REASON, REVERSAL)
        except FlowNotFoundError:
            return None
        return TransferState(v.get(STATUS, ""), v.get(STAGE, ""), v.get(REASON, ""), v.get(REVERSAL, ""))

    async def wait_until_finished(self, transfer_id: str, timeout: timedelta) -> TransferState | None:
        await self.client.wait_for_flow(transfer_id, timeout)
        return await self.get_transfer_state(transfer_id)

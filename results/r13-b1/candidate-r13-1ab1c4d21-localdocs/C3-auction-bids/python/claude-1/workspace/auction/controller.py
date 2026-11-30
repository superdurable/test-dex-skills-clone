"""Minimal controller: start the lot, place bids, end it, read state and pages."""
import asyncio
import os
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, PullWorkerOptions, Registry,
    RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import (
    BID_COUNT, END_KIND, END_NOTE, STATUS, TITLE, AuctionLotFlow, BidRequest, PageRequest,
)

ADDRESS = os.environ.get("DEX_ADDRESS", "127.0.0.1:48801")


@dataclass
class LotState:
    status: str  # "open" | "ended"
    end_kind: str  # "" | closed_by_seller | unsold_no_bids_30_days
    end_note: str
    bids_accepted: int


class AuctionController:
    def __init__(self, address: str = ADDRESS, cache_dir: str = ".dex-blob-cache") -> None:
        self.address = address
        self.flow = AuctionLotFlow()
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self._task: asyncio.Task | None = None

    async def start_service(self) -> None:
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def stop_service(self) -> None:
        await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()

    async def open_lot(self, lot_id: str, title: str = "") -> str:
        return await self.client.start_flow(
            self.flow, lot_id, None,
            StartFlowOptions(request_id=f"open-{lot_id}", ignore_already_started=True)
            .with_attribute(STATUS, "open").with_attribute(TITLE, title))

    async def place_bid(self, lot_id: str, bidder: str, amount: float) -> tuple[bool, str]:
        """Returns (accepted, reason). Retries lock/transient conflicts so a valid bid is not lost."""
        delay = 0.05
        for _ in range(8):
            try:
                r = await self.client.invoke_rpc(
                    self.flow.place_bid, lot_id, BidRequest(bidder, amount))
                return r.accepted, r.reason
            except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
                return False, "auction has ended"
            except RpcLockConflictError:
                pass
            except DexServiceError as e:  # e.g. full queue under a burst: back off, retry
                if "EXHAUSTED" not in str(e.code).upper():
                    raise
            await asyncio.sleep(delay)
            delay = min(delay * 2, 1.0)
        return False, "temporarily busy, please retry"

    async def end_auction(self, lot_id: str, note: str) -> tuple[bool, str]:
        for _ in range(10):
            try:
                r = await self.client.invoke_rpc(self.flow.end_auction, lot_id, note)
                return r.ended, r.reason
            except RpcLockConflictError:
                await asyncio.sleep(0.1)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return False, "auction has already ended"
        return False, "temporarily busy, please retry"

    async def get_state(self, lot_id: str) -> LotState | None:
        try:
            v = await self.client.get_attributes(lot_id, STATUS, END_KIND, END_NOTE, BID_COUNT)
        except FlowNotFoundError:
            return None
        return LotState(v.get(STATUS, ""), v.get(END_KIND, ""), v.get(END_NOTE, ""), v.get(BID_COUNT, 0))

    async def get_bids(self, lot_id: str, page: int = 0):
        """Newest first, 50 per page; page 0 is newest. Returns BidPage or None."""
        try:
            return await self.client.invoke_rpc(self.flow.get_bids_page, lot_id, PageRequest(page))
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            return None

"""Minimal controller: starts the process, triggers each user action, reads state."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, PullWorkerOptions, Registry, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from auction.flow import (
    BIDS, END_INFO, END_REASON, STATUS, TOTAL_BIDS, BidReceipt, BidRequest,
    EndReceipt, LotAuctionFlow, LotStart, validate_bid,
)

PAGE_SIZE = 50
FLOW = LotAuctionFlow()


@dataclass(frozen=True)
class LotView:
    status: str          # "open" or "ended"
    how_ended: str       # "", "ended_by_seller", "unsold_no_bids_for_30_days"
    closing_note: str
    total_bids_accepted: int
    bids_kept: int


@dataclass(frozen=True)
class BidsPage:
    bids: list           # newest first
    page: int
    has_older: bool


class AuctionController:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self._address = server_address
        self._cache_dir = cache_dir

    async def start(self) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 28))
        registry = Registry([FLOW], allow_async_handlers=True)
        self._worker = AsyncWorker(
            registry, self._cache,
            WorkerOptions(server_address=self._address,
                          pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        self._client = AsyncClient(registry, self._cache,
                                   ClientOptions(server_address=self._address))
        self._task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self._worker.close()
        await self._task
        await self._client.close()
        self._cache.close()

    async def open_lot(self, lot_id: str) -> None:
        """Start the auction for a lot; repeating the call is harmless."""
        try:
            await self._client.start_flow(
                FLOW, lot_id, LotStart(lot_id),
                StartFlowOptions(request_id=f"open-{lot_id}", ignore_already_started=True),
            )
        except FlowAlreadyStartedError:
            pass

    async def place_bid(self, lot_id: str, bidder: str | None, amount) -> BidReceipt:
        """Invalid bids are refused locally with the reason; valid ones are never refused for
        concurrency. Only a full queue (>1000 unprocessed bids) is retried with backoff."""
        text = None if amount is None else str(amount)
        _, error = validate_bid(bidder, text)
        if error:
            return BidReceipt(False, error)
        delay = 0.05
        for attempt in range(8):
            try:
                return await self._client.invoke_rpc(
                    FLOW.place_bid, lot_id, BidRequest(bidder, text))
            except DexServiceError as e:
                if "RESOURCE_EXHAUSTED" not in str(e.code).upper() or attempt == 7:
                    raise
                await asyncio.sleep(delay)
                delay = min(delay * 2, 2)
        raise AssertionError("unreachable")

    async def end_auction(self, lot_id: str, note: str = "") -> EndReceipt:
        return await self._client.invoke_rpc(FLOW.end_auction, lot_id, note)

    async def get_lot(self, lot_id: str) -> LotView:
        v = await self._client.get_attributes(
            lot_id, STATUS, END_REASON, END_INFO, TOTAL_BIDS, BIDS)
        ended = v.get(STATUS, "OPEN") == "ENDED"
        info = v.get(END_INFO)
        return LotView(
            "ended" if ended else "open", v.get(END_REASON, "") or "",
            info.note if info else "", v.get(TOTAL_BIDS, 0) or 0,
            len(v.get(BIDS) or []),
        )

    async def get_bids(self, lot_id: str, page: int = 0) -> BidsPage:
        """Newest first, 50 per page; page 0 is the newest."""
        v = await self._client.get_attributes(lot_id, BIDS)
        newest_first = list(reversed(v.get(BIDS) or []))
        start = page * PAGE_SIZE
        return BidsPage(newest_first[start:start + PAGE_SIZE], page,
                        len(newest_first) > start + PAGE_SIZE)

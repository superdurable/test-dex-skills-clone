"""Application boundary: the only code that talks to Dex about a lot."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, DexServiceError, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, PullWorkerOptions,
    Registry, RpcLockConflictError, StartFlowOptions, StepExecutionId, TimerId,
    WorkerOptions, open_blob_cache,
)

from .flow import (
    BID_CHUNKS, CHUNK_SIZE, IDLE_TIMER_ID, CURRENT, ENDED, LOT_STATE, OPEN, AuctionLotFlow, Bid, BidReceipt,
    BidRequest, EndReceipt, EndRequest, LotSpec, LotState, chunk_key,
)

LOT = AuctionLotFlow()  # one instance, shared by Registry and Client calls


@dataclass(frozen=True)
class LotStatus:
    is_open: bool
    end_reason: str  # "" while open
    closing_note: str
    total_bids: int


@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]  # newest first
    older_cursor: int | None  # pass as `before` for the next (older) page; None = no older bids kept


class AuctionService:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([LOT], allow_async_handlers=True)
        self._worker = AsyncWorker(registry, self._cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task:
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # ---- actions ----
    async def open_lot(self, lot_id: str, title: str = "") -> str:
        options = StartFlowOptions(
            request_id=f"open-{lot_id}", ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW)
        return await self.client.start_flow(LOT, _flow_id(lot_id), LotSpec(lot_id, title), options)

    async def place_bid(self, lot_id: str, bidder: str | None, amount_usd_cents: int | None) -> BidReceipt:
        """Invalid bids are refused with a reason; lock contention never applies (no locks)."""
        try:
            return await self.client.invoke_rpc(
                LOT.place_bid, _flow_id(lot_id), BidRequest(bidder, amount_usd_cents))
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "The auction has ended.")

    async def end_auction(self, lot_id: str, closing_note: str = "") -> EndReceipt:
        try:
            return await self.client.invoke_rpc(
                LOT.end_auction, _flow_id(lot_id), EndRequest(closing_note))
        except FlowNotActiveOrNotFoundError:
            return EndReceipt(False, "The auction has already ended.")

    # ---- reads ----
    async def get_status(self, lot_id: str) -> LotStatus | None:
        try:
            values = await self.client.get_attributes(_flow_id(lot_id), LOT_STATE)
        except FlowNotFoundError:
            return None
        return _status(values.get(LOT_STATE) or LotState())

    async def get_bids(self, lot_id: str, before: int | None = None) -> BidPage | None:
        """Newest-first page of up to 50 bids with sequence < `before` (None = newest)."""
        flow_id = _flow_id(lot_id)
        try:
            for _ in range(5):  # retry if a chunk rolled over between the two reads
                state = (await self.client.get_attributes(flow_id, LOT_STATE)).get(LOT_STATE) or LotState()
                end = state.next_sequence if before is None else min(before, state.next_sequence)
                start = max(end - CHUNK_SIZE, state.oldest_sequence)
                if end <= start:
                    return BidPage([], None)
                current_start = state.next_sequence // CHUNK_SIZE * CHUNK_SIZE
                firsts = range(start // CHUNK_SIZE * CHUNK_SIZE, end, CHUNK_SIZE)
                keys = {f: (CURRENT if f == current_start else chunk_key(f)) for f in firsts}
                reads = [BID_CHUNKS.instance(k) for k in keys.values()]
                values = await self.client.get_attributes(flow_id, LOT_STATE, *reads)
                again = values.get(LOT_STATE) or LotState()
                if again.next_sequence // CHUNK_SIZE != state.next_sequence // CHUNK_SIZE:
                    continue
                bids = [b for k in keys.values()
                        for b in (values.get(BID_CHUNKS.instance(k)) or _EMPTY).bids
                        if start <= b.sequence < end]
                bids.sort(key=lambda b: b.sequence, reverse=True)
                return BidPage(bids, start if start > state.oldest_sequence else None)
            raise RuntimeError("bid history kept rolling over; retry")
        except FlowNotFoundError:
            return None

    async def skip_idle_timer(self, lot_id: str) -> None:
        """Test/operator aid: make the pending 30-day timer fire now."""
        for attempt in range(20):  # the wait registers shortly after start
            try:
                await self.client.skip_timer(
                    _flow_id(lot_id), StepExecutionId("AwaitBids"), TimerId(condition_id=IDLE_TIMER_ID))
                return
            except DexServiceError:
                if attempt == 19:
                    raise
                await asyncio.sleep(0.5)


def _flow_id(lot_id: str) -> str:
    return f"auction-lot-{lot_id}"


def _status(state: LotState) -> LotStatus:
    return LotStatus(state.status == OPEN, state.end_reason, state.closing_note, state.next_sequence)


from .flow import BidChunk  # noqa: E402

_EMPTY = BidChunk()

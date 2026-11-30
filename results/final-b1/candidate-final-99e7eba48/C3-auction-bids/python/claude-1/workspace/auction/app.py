"""Composition and the application boundary for the auction house."""

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    Registry,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    TimerId,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    CHUNK_SIZE,
    CHUNKS,
    END_REQUEST,
    INACTIVITY_TIMER_ID,
    LEDGER,
    RETAINED_BIDS,
    AuctionFlow,
    Bid,
    BidReceipt,
    BidRequest,
    EndReceipt,
    EndRequest,
    Ledger,
    LotOutcome,
    PendingEnd,
    chunk_first_seq,
    chunk_key,
    validate_bid,
)

PAGE_SIZE = CHUNK_SIZE
AUCTION_FLOW = AuctionFlow()


@dataclass(frozen=True)
class BidsPage:
    page: int
    bids: list[Bid]  # newest first
    has_older: bool
    total_bids: int


@dataclass(frozen=True)
class LotStatus:
    state: str  # "open" | "ending" | "ended"
    reason: str = ""  # how it ended
    note: str = ""
    total_bids: int = 0


def lot_flow_id(lot_id: str) -> str:
    return f"lot-{lot_id}"


class AuctionService:
    """Everything a user action needs; one instance per process."""

    def __init__(self, client: AsyncClient) -> None:
        self._client = client

    async def open_lot(self, lot_id: str) -> None:
        options = StartFlowOptions(
            request_id=f"open-{lot_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            await self._client.start_flow(
                AUCTION_FLOW, lot_flow_id(lot_id), PendingEnd(), options
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"lot {lot_id} already exists") from error

    async def place_bid(self, lot_id: str, bidder: str, amount: str) -> BidReceipt:
        _, problem = validate_bid(bidder, amount)  # refuse right away, locally too
        if problem:
            return BidReceipt(False, problem)
        try:
            result = await self._client.invoke_rpc(
                AUCTION_FLOW.place_bid, lot_flow_id(lot_id), BidRequest(bidder, amount)
            )
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "the lot has ended or does not exist")
        return result

    async def end_lot(self, lot_id: str, note: str = "") -> EndReceipt:
        for attempt in range(5):
            try:
                return await self._client.invoke_rpc(
                    AUCTION_FLOW.end_lot, lot_flow_id(lot_id), EndRequest(note)
                )
            except FlowNotActiveOrNotFoundError:
                return EndReceipt(False, "the lot has ended or does not exist")
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * (attempt + 1))
        return EndReceipt(False, "busy, try again")

    async def get_status(self, lot_id: str) -> LotStatus:
        flow_id = lot_flow_id(lot_id)
        info = await self._client.describe_flow(flow_id)
        values = await self._client.get_attributes(flow_id, LEDGER, END_REQUEST)
        total = (values.get(LEDGER) or Ledger()).total_bids
        if info.status is FlowStatus.RUNNING:
            return LotStatus("ending" if values.get(END_REQUEST) else "open", total_bids=total)
        result = await self._client.wait_for_flow(flow_id, timedelta(seconds=10))
        outcome = result.single_output(LotOutcome)
        return LotStatus("ended", outcome.reason, outcome.note, outcome.total_bids)

    async def get_bids_page(self, lot_id: str, page: int = 0) -> BidsPage:
        """Newest-first page; page 0 is the newest 50 bids."""
        if page < 0:
            raise ValueError("page must not be negative")
        flow_id = lot_flow_id(lot_id)
        for _ in range(5):
            ledger = (await self._client.get_attributes(flow_id, LEDGER)).get(LEDGER) or Ledger()
            total = ledger.total_bids
            top = total - page * PAGE_SIZE
            floor = max(1, total - RETAINED_BIDS + 1)
            if top < floor:
                return BidsPage(page, [], False, total)
            low = max(top - PAGE_SIZE + 1, floor)
            firsts = sorted({chunk_first_seq(s) for s in (low, top)})
            keys = [chunk_key(f, total) for f in firsts]
            values = await self._client.get_attributes(
                flow_id, LEDGER, *[CHUNKS.instance(k) for k in keys]
            )
            fresh = (values.get(LEDGER) or Ledger()).total_bids
            if fresh != total and any(
                chunk_key(f, fresh) != k for f, k in zip(firsts, keys)
            ):
                continue  # a chunk was archived meanwhile; read again
            bids = [
                bid
                for key in keys
                for bid in (values.get(CHUNKS.instance(key)) or _EMPTY).bids
                if low <= bid.seq <= top
            ]
            bids.sort(key=lambda b: b.seq, reverse=True)
            return BidsPage(page, bids, low > floor, total)
        raise RuntimeError("bids changed too quickly to read a stable page; retry")

    async def expire_for_inactivity(self, lot_id: str) -> None:
        """Test aid: fire the pending 30-day Timer now (never shortens the duration)."""
        flow_id = lot_flow_id(lot_id)
        ledger = (await self._client.get_attributes(flow_id, LEDGER)).get(LEDGER) or Ledger()
        for attempt in range(20):  # the Timer exists once the first wait has started
            try:
                await self._client.skip_timer(
                    flow_id,
                    StepExecutionId("AwaitLotEvents", ledger.waits_started + 1),
                    TimerId(condition_id=INACTIVITY_TIMER_ID),
                )
                return
            except DexServiceError:
                await asyncio.sleep(0.25)
        raise RuntimeError("the inactivity Timer is not pending")


from .flow import BidChunk  # noqa: E402

_EMPTY = BidChunk()


class AuctionApplication:
    """Starts the Worker and Client; ``async with`` it to get the service."""

    def __init__(self, server_address: str = "127.0.0.1:8801", cache_dir: str = ".dex-blob-cache") -> None:
        self._address = server_address
        self._cache_dir = cache_dir

    async def __aenter__(self) -> AuctionService:
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 28))
        self._registry = Registry([AUCTION_FLOW], allow_async_handlers=True)
        self._worker = AsyncWorker(
            self._registry, self._cache, WorkerOptions(server_address=self._address)
        )
        self._client = AsyncClient(
            self._registry, self._cache, ClientOptions(server_address=self._address)
        )
        self._task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)
        return AuctionService(self._client)

    async def __aexit__(self, *exc: object) -> None:
        await self._worker.close()
        await self._task
        await self._client.close()
        self._cache.close()

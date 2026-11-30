"""Application boundary: wiring (Worker + Client) and the user-facing actions."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    BID_CHUNKS,
    CHUNK_SIZE,
    CURRENT_CHUNK,
    INACTIVITY_LIMIT,
    LOT_STATE,
    NEXT_SEQ,
    RETAINED_BIDS,
    STATUS_OPEN,
    AuctionLotFlow,
    Bid,
    BidReceipt,
    BidRequest,
    EndAuctionRequest,
    LotStart,
    chunk_key,
)

PAGE_SIZE = 50


@dataclass(frozen=True)
class LotView:
    lot_id: str
    exists: bool
    status: str = ""          # "open" | "ended"
    outcome: str = ""         # how it ended
    closing_note: str = ""
    title: str = ""
    total_bids: int = 0


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]                    # newest first, at most 50
    next_before_seq: int | None        # pass back to get the next older page


class AuctionApp:
    def __init__(self, server_address: str, inactivity: timedelta = INACTIVITY_LIMIT,
                 blob_cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = AuctionLotFlow(inactivity)
        self._cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self._worker = AsyncWorker(
            registry,
            self._cache,
            WorkerOptions(
                server_address=server_address,
                pull=PullWorkerOptions(max_concurrent_tasks=64),
            ),
        )
        self.client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # ---- user actions ----------------------------------------------------

    async def open_lot(self, lot_id: str, title: str) -> None:
        try:
            await self.client.start_flow(
                self.flow, lot_id, LotStart(title),
                StartFlowOptions(
                    request_id=f"open-{lot_id}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"lot {lot_id} already exists") from error

    async def place_bid(self, lot_id: str, bidder: str, amount_usd: str) -> BidReceipt:
        """Never refuses a valid bid because of concurrency (no locks involved)."""
        try:
            return await self.client.invoke_rpc(
                self.flow.place_bid, lot_id, BidRequest(bidder, amount_usd)
            )
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "the auction has ended")
        except FlowNotFoundError:
            return BidReceipt(False, "no such lot")

    async def end_auction(self, lot_id: str, closing_note: str) -> BidReceipt:
        try:
            return await self.client.invoke_rpc(
                self.flow.end_auction, lot_id, EndAuctionRequest(closing_note)
            )
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "the auction has already ended")
        except FlowNotFoundError:
            return BidReceipt(False, "no such lot")

    # ---- reads -----------------------------------------------------------

    async def get_lot(self, lot_id: str) -> LotView:
        try:
            values = await self.client.get_attributes(lot_id, LOT_STATE, NEXT_SEQ)
        except FlowNotFoundError:
            return LotView(lot_id, False)
        state = values.get(LOT_STATE)
        if state is None:  # opened but first Step not yet run
            return LotView(lot_id, True, STATUS_OPEN, total_bids=values.get(NEXT_SEQ, 0))
        return LotView(lot_id, True, state.status, state.outcome, state.closing_note,
                       state.title, values.get(NEXT_SEQ, 0))

    async def get_bids_page(self, lot_id: str, before_seq: int | None = None) -> BidsPage:
        """Newest first, 50 per page. Start with before_seq=None, then pass the
        returned next_before_seq to page back. Bids older than the newest 2,000
        are not kept."""
        def candidates(hi: int) -> list[int]:
            lo = max(0, hi - PAGE_SIZE)
            return list(range(lo // CHUNK_SIZE * CHUNK_SIZE, (hi - 1) // CHUNK_SIZE * CHUNK_SIZE + 1, CHUNK_SIZE)) if hi > 0 else []

        reads = [NEXT_SEQ, BID_CHUNKS.instance(CURRENT_CHUNK)]
        if before_seq is not None:
            reads += [BID_CHUNKS.instance(chunk_key(f)) for f in candidates(before_seq)]
        try:
            values = await self.client.get_attributes(lot_id, *reads)
        except FlowNotFoundError:
            return BidsPage([], None)
        total = values.get(NEXT_SEQ, 0)
        current = values.get(BID_CHUNKS.instance(CURRENT_CHUNK))
        window_start = max(0, total - RETAINED_BIDS)
        hi = total if before_seq is None else min(before_seq, total)
        if hi <= window_start:
            return BidsPage([], None)
        lo = max(window_start, hi - PAGE_SIZE)
        current_first = total - (len(current.bids) if current else 0)

        by_seq: dict[int, Bid] = {}
        missing = []
        for first in candidates(hi):
            if first == current_first:
                continue
            inst = BID_CHUNKS.instance(chunk_key(first))
            chunk = values.get(inst)
            if chunk is None and before_seq is None:
                missing.append(inst)
            elif chunk is not None:
                by_seq.update({b.seq: b for b in chunk.bids})
        if missing:
            more = await self.client.get_attributes(lot_id, *missing)
            for inst in missing:
                chunk = more.get(inst)
                if chunk is not None:
                    by_seq.update({b.seq: b for b in chunk.bids})
        if current:
            by_seq.update({b.seq: b for b in current.bids})

        page = [by_seq[s] for s in range(hi - 1, lo - 1, -1) if s in by_seq]
        return BidsPage(page, lo if lo > window_start else None)

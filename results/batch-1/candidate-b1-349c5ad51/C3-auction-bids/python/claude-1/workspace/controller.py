"""Minimal controller for the auction lot process.

Starts the Worker and Client, exposes every user action as a function, and
reads state. Run a local Dex first (`dexcli dev`), then `python controller.py`
for a scripted walk-through. There are no external services to replace: the
lot needs none.
"""

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    Registry,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from auction.lot_flow import (
    ACCEPTED_COUNT,
    BID_CHUNKS,
    CHUNK_SIZE,
    CURRENT_CHUNK,
    OUTCOME,
    PAGE_SIZE,
    RETAINED_FROM,
    AuctionLotFlow,
    Bid,
    BidReceipt,
    BidSubmission,
    EndReceipt,
    EndRequest,
    chunk_key,
)

SERVER_ADDRESS = "127.0.0.1:8801"


def lot_flow_id(lot_id: str) -> str:
    return f"auction-lot-{lot_id}"


@dataclass(frozen=True)
class LotStatus:
    state: str  # "open" or "ended"
    how_ended: str | None = None  # "ENDED_BY_SELLER" or "UNSOLD"
    closing_note: str | None = None


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]  # newest first
    older_before: int | None  # pass as `before` for the next older page; None = no older bids kept


class AuctionController:
    def __init__(self, client: AsyncClient, flow: AuctionLotFlow) -> None:
        self.client = client
        self.flow = flow

    # --- user actions -------------------------------------------------

    async def open_lot(self, lot_id: str) -> str:
        """Start the lot. Retrying the same call is safe."""
        try:
            return await self.client.start_flow(
                self.flow,
                lot_flow_id(lot_id),
                None,
                StartFlowOptions(
                    request_id=f"open-lot-{lot_id}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError:
            raise ValueError(f"lot {lot_id} already exists") from None

    async def place_bid(self, lot_id: str, bidder: str, amount_usd: float) -> BidReceipt:
        """Invalid bids come back refused with the reason; valid bids are never refused for contention."""
        try:
            return await self.client.invoke_rpc(
                self.flow.place_bid, lot_flow_id(lot_id), BidSubmission(bidder, amount_usd)
            )
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "This lot has ended or does not exist.")

    async def end_auction(self, lot_id: str, closing_note: str) -> EndReceipt:
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(
                    self.flow.end_auction, lot_flow_id(lot_id), EndRequest(closing_note)
                )
            except RpcLockConflictError:
                await asyncio.sleep(0.1 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                return EndReceipt(False, "This lot has already ended or does not exist.")
        return EndReceipt(False, "The lot is busy; try again.")

    # --- reads ----------------------------------------------------------

    async def read_status(self, lot_id: str) -> LotStatus:
        values = await self.client.get_attributes(lot_flow_id(lot_id), OUTCOME)
        outcome = values.get(OUTCOME)
        if outcome is None:
            return LotStatus("open")
        return LotStatus("ended", outcome.kind, outcome.closing_note or None)

    async def read_bids_page(self, lot_id: str, before: int | None = None) -> BidsPage:
        """Newest-first page of up to 50 bids with sequence < `before` (None = newest)."""
        flow_id = lot_flow_id(lot_id)
        counters = (ACCEPTED_COUNT, RETAINED_FROM)
        values = await self.client.get_attributes(flow_id, *counters)
        for _ in range(5):
            count = values.get(ACCEPTED_COUNT) or 0
            keys = _chunk_keys(count, _page_range(count, values.get(RETAINED_FROM) or 1, before))
            values = await self.client.get_attributes(
                flow_id, *counters, *(BID_CHUNKS.instance(key) for key in keys)
            )
            new_count = values.get(ACCEPTED_COUNT) or 0
            retained_from = values.get(RETAINED_FROM) or 1
            hi_lo = _page_range(new_count, retained_from, before)
            if set(_chunk_keys(new_count, hi_lo)) <= set(keys):  # snapshot covers the page
                break
        else:
            raise RuntimeError("lot is changing too fast to page; retry")
        high, low = hi_lo
        bids: list[Bid] = []
        for sequence in range(high, low - 1, -1):
            key = _chunk_keys(new_count, (sequence, sequence))[0]
            chunk = values.get(BID_CHUNKS.instance(key))
            bids.extend(b for b in (chunk.bids if chunk else []) if b.sequence == sequence)
        older = low if low > retained_from else None
        return BidsPage(bids, older)


def _page_range(count: int, retained_from: int, before: int | None) -> tuple[int, int]:
    high = count if before is None else min(before - 1, count)
    low = max(high - PAGE_SIZE + 1, retained_from)
    return (high, low) if high >= low else (0, 1)


def _chunk_keys(count: int, span: tuple[int, int]) -> list[str]:
    high, low = span
    current_index = count // CHUNK_SIZE
    keys: list[str] = []
    for sequence in range(high, low - 1, -1) if high >= low else []:
        index = (sequence - 1) // CHUNK_SIZE
        key = CURRENT_CHUNK if index == current_index else chunk_key(index * CHUNK_SIZE + 1)
        if key not in keys:
            keys.append(key)
    return keys


async def demo() -> None:
    flow = AuctionLotFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=SERVER_ADDRESS))
    client = AsyncClient(registry, cache, ClientOptions(server_address=SERVER_ADDRESS))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        app = AuctionController(client, flow)
        lot = f"demo-{uuid4().hex[:8]}"
        await app.open_lot(lot)
        print("invalid:", await app.place_bid(lot, "", 10), await app.place_bid(lot, "ann", 0))
        receipts = await asyncio.gather(
            *(app.place_bid(lot, f"bidder-{i}", 10 + i) for i in range(120))
        )
        print("accepted:", sum(r.accepted for r in receipts), "of", len(receipts))
        print("end:", await app.end_auction(lot, "Sold to the highest bidder."))
        print("late bid:", await app.place_bid(lot, "late", 999))
        await client.wait_for_flow(flow_id=lot_flow_id(lot), timeout=timedelta(seconds=30))
        print("status:", await app.read_status(lot))
        page = await app.read_bids_page(lot)
        print("newest page:", [b.sequence for b in page.bids][:3], "...", len(page.bids), "bids")
        page2 = await app.read_bids_page(lot, page.older_before)
        print("older page:", page2.bids[0].sequence, "to", page2.bids[-1].sequence)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(demo())

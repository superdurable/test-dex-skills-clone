"""Application boundary: the only code that talks to Dex on behalf of users."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from dex import (
    AsyncClient,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    TimerId,
)

from .flow import (
    BID_CHUNKS,
    CHUNK_SIZE,
    ENDED,
    INACTIVITY_TIMER,
    LEDGER,
    LOT_STATUS,
    OPEN,
    PAGE_SIZE,
    TAIL,
    AuctionLotFlow,
    Bid,
    BidRequest,
    BidResult,
    EndResult,
    Ledger,
    Wake,
    chunk_key,
    validate_bid,
)


@dataclass(frozen=True)
class LotView:
    state: str  # "open", "ended" (by the seller) or "unsold" (30 days without bids)
    closing_note: str = ""


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]  # newest first, at most 50
    next_cursor: int | None  # pass back as `before` to get the next older page; None = no older bids kept


class LotNotFound(Exception):
    pass


class AuctionService:
    def __init__(self, client: AsyncClient, flow: AuctionLotFlow) -> None:
        self._client = client
        self._flow = flow

    async def open_lot(self, lot_id: str) -> None:
        options = StartFlowOptions(
            request_id=f"open-lot-{lot_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            await self._client.start_flow(self._flow, lot_id, Wake(), options)
        except FlowAlreadyStartedError as error:
            raise ValueError(f"lot {lot_id} already exists") from error

    async def place_bid(self, lot_id: str, bidder: str, amount_usd: float) -> BidResult:
        request = BidRequest(bidder, amount_usd)
        reason = validate_bid(request)
        if reason:  # refuse locally too; the Flow re-validates authoritatively
            return BidResult(False, reason)
        # Lock conflicts cannot occur (the RPC takes no locks); retry only transport-level races.
        for attempt in range(5):
            try:
                return await self._client.invoke_rpc(self._flow.place_bid, lot_id, request)
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                return BidResult(False, "This auction has ended.")
        raise RuntimeError("bid could not be submitted")

    async def end_auction(self, lot_id: str, closing_note: str) -> EndResult:
        try:
            return await self._client.invoke_rpc(self._flow.end_auction, lot_id, closing_note)
        except FlowNotActiveOrNotFoundError:
            return EndResult(False, "This auction has already ended.")

    async def get_lot(self, lot_id: str) -> LotView:
        try:
            values = await self._client.get_attributes(lot_id, LOT_STATUS)
        except FlowNotFoundError as error:
            raise LotNotFound(lot_id) from error
        status = values.get(LOT_STATUS)
        return LotView(status.state, status.closing_note) if status else LotView(OPEN)

    async def get_bids(self, lot_id: str, before: int | None = None) -> BidsPage:
        """Newest-first page of up to 50 bids with number < `before` (None = newest)."""
        try:
            for _ in range(5):
                page = await self._try_page(lot_id, before)
                if page is not None:
                    return page
        except FlowNotFoundError as error:
            raise LotNotFound(lot_id) from error
        raise RuntimeError("bids kept changing while reading; retry")

    async def _try_page(self, lot_id: str, before: int | None) -> BidsPage | None:
        planned = (await self._client.get_attributes(lot_id, LEDGER)).get(LEDGER) or Ledger()
        end = planned.accepted_count if before is None else min(before - 1, planned.accepted_count)
        start = max(end - PAGE_SIZE, planned.oldest_retained_index)  # 0-based [start, end)
        if end <= start:
            return BidsPage([], None)
        first_chunk, last_chunk = start // CHUNK_SIZE, (end - 1) // CHUNK_SIZE
        wanted = [i for i in range(first_chunk, last_chunk + 1) if i < planned.archived_chunks]
        # One request = one consistent snapshot of ledger, tail and the chunks.
        values = await self._client.get_attributes(
            lot_id, LEDGER, TAIL, *[BID_CHUNKS.instance(chunk_key(i)) for i in wanted]
        )
        ledger = values.get(LEDGER) or Ledger()
        if ledger.archived_chunks != planned.archived_chunks:
            return None  # a chunk was archived or pruned meanwhile: plan again
        pool: dict[int, Bid] = {}
        for i in wanted:
            for bid in values.get(BID_CHUNKS.instance(chunk_key(i))) or []:
                pool[bid.number] = bid
        for bid in values.get(TAIL) or []:
            pool[bid.number] = bid
        if before is None:  # tail may have grown between the two reads
            end = ledger.accepted_count
            start = max(end - PAGE_SIZE, ledger.oldest_retained_index)
        numbers = range(end, start, -1)  # bid numbers are 1-based: index i is number i+1
        page = [pool[n] for n in numbers if n in pool]
        if len(page) != len(numbers):
            return None
        next_cursor = page[-1].number if start > ledger.oldest_retained_index else None
        return BidsPage(page, next_cursor)

    async def recorded_count(self, lot_id: str) -> int:
        """Bids recorded so far (accepted bids are recorded asynchronously, in acceptance order)."""
        values = await self._client.get_attributes(lot_id, LEDGER)
        return (values.get(LEDGER) or Ledger()).accepted_count

    async def skip_idle_timer(self, lot_id: str, step_execution_number: int = 1) -> None:
        """Operator/test hook: make the pending 30-day Timer fire now."""
        for _ in range(50):  # the Timer is pending only once the lot's first wait has committed
            try:
                await self._client.skip_timer(
                    lot_id,
                    StepExecutionId("AwaitBids", step_execution_number),
                    TimerId(condition_id=INACTIVITY_TIMER),
                )
                return
            except DexServiceError:
                await asyncio.sleep(0.2)
        raise RuntimeError("idle Timer never became pending")


__all__ = ["AuctionService", "LotView", "BidsPage", "LotNotFound", "ENDED"]

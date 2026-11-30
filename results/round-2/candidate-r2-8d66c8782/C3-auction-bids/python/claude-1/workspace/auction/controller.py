"""Minimal controller: starts a lot and exposes every user action and read."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    TimerId,
)

from .app import LOT_FLOW
from .flow import (
    BID_CHUNKS,
    CURRENT,
    INACTIVITY_TIMER_ID,
    LEDGER,
    LOT_RESULT,
    PAGE_SIZE,
    STATUS_OPEN,
    Bid,
    BidReceipt,
    BidRequest,
    CloseRequest,
    LedgerState,
    chunk_token,
)


@dataclass(frozen=True)
class LotStatus:
    status: str  # "open" | "ended"
    outcome: str = ""  # "" while open; "closed_by_seller" | "unsold" when ended
    closing_note: str = ""


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]  # newest first
    next_page_token: str = ""  # "" means no older bids are kept


class LotNotFound(Exception):
    pass


class AuctionController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    # --- user actions -------------------------------------------------

    async def open_lot(self, lot_id: str) -> None:
        """Seller opens a lot. Safe to repeat for the same lot."""
        try:
            await self.client.start_flow(
                LOT_FLOW,
                lot_id,
                None,
                StartFlowOptions(
                    request_id=f"open-{lot_id}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError:
            pass  # the lot already exists under another request

    async def place_bid(self, lot_id: str, bidder: str | None, amount_usd: float | None) -> BidReceipt:
        """A valid bid is queued durably; an invalid one is refused with the reason."""
        for attempt in range(5):
            try:
                return await self.client.invoke_rpc(
                    LOT_FLOW.place_bid, lot_id, BidRequest(bidder, amount_usd)
                )
            except RpcLockConflictError:
                continue  # place_bid takes no locks; defensive only
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return BidReceipt(False, "The auction has ended.")
        return BidReceipt(False, "Please try again.")

    async def close_lot(self, lot_id: str, note: str) -> BidReceipt:
        """Seller ends the auction. Bids accepted before this still count."""
        try:
            return await self.client.invoke_rpc(LOT_FLOW.close_lot, lot_id, CloseRequest(note))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return BidReceipt(False, "The auction has already ended.")

    # --- reads --------------------------------------------------------

    async def get_status(self, lot_id: str) -> LotStatus:
        try:
            values = await self.client.get_attributes(lot_id, LOT_RESULT)
        except FlowNotFoundError as error:
            raise LotNotFound(lot_id) from error
        result = values.get(LOT_RESULT)
        if result is None:
            return LotStatus(STATUS_OPEN)
        return LotStatus(result.status, result.outcome, result.closing_note)

    async def get_bids_page(self, lot_id: str, page_token: str = "") -> BidsPage:
        """Newest first, 50 per page. Pass the previous next_page_token to go back."""
        instance = page_token or CURRENT
        if instance != CURRENT and not (len(instance) == 20 and instance.isdigit()):
            raise ValueError(f"invalid page token {page_token!r}")
        try:
            values = await self.client.get_attributes(
                lot_id, LEDGER, BID_CHUNKS.instance(instance)
            )
        except FlowNotFoundError as error:
            raise LotNotFound(lot_id) from error
        ledger = values.get(LEDGER) or LedgerState()
        chunk = values.get(BID_CHUNKS.instance(instance))
        if chunk is None:
            if instance == CURRENT:
                return BidsPage([])
            raise ValueError(f"page {page_token!r} is no longer kept")
        bids = list(reversed(chunk.bids))
        if instance == CURRENT:
            older = ledger.newest_archived_token
        else:
            first = int(instance)
            older = chunk_token(first - PAGE_SIZE) if instance > ledger.oldest_retained_token else ""
        return BidsPage(bids, older)

    # --- test tooling (not a user action) -----------------------------

    async def expire_inactivity_window(self, lot_id: str) -> None:
        """Fire the current 30-day Timer now, keeping the real duration."""
        values = await self.client.get_attributes(lot_id, LEDGER)
        ledger = values.get(LEDGER) or LedgerState()
        await self.client.skip_timer(
            lot_id,
            StepExecutionId("AwaitActivity", ledger.waits_started + 1),
            TimerId(INACTIVITY_TIMER_ID),
        )

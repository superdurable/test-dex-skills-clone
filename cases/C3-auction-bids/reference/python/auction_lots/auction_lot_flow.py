"""AuctionLotFlow: take bids until the seller ends the lot or 30 days pass without a bid."""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    rpc,
)

INACTIVITY_LIMIT = timedelta(days=30)
BIDS_PER_CHUNK = 50
# 40 archived chunks of 50 cover the newest 2,000 bids.
KEPT_ARCHIVED_CHUNKS = 40
CURRENT_CHUNK = "current"


@dataclass(frozen=True)
class Lot:
    lot_id: str
    title: str


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class RecordedBid:
    sequence: int
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class BidChunk:
    bids: list[RecordedBid] = field(default_factory=list)


@dataclass(frozen=True)
class LotState:
    next_sequence: int
    current_chunk_index: int
    oldest_kept_chunk: int


@dataclass(frozen=True)
class EndRequest:
    note: str


@dataclass(frozen=True)
class AwaitBidsInput:
    # Set when the seller ended the lot while bids were still queued.
    end_note: str | None = None


@dataclass(frozen=True)
class LotOutcome:
    outcome: str
    note: str


LOT_STATE = Attribute("lot-state", LotState)
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)

# Declared first: queued bids win over a pending end request.
BIDS = Channel("bids", BidRequest)
END_REQUESTS = Channel("end-requests", EndRequest)


def archived_chunk_key(chunk_index: int) -> str:
    return str(chunk_index).zfill(20)


# dex:group group-id:open group-label:"Open"
# dex:explanation text:"Open the lot for bidding."
class OpenLot(Step[Lot]):
    def execute(self, context: Context, input: Lot) -> StepDecision:
        LOT_STATE.set(context, LotState(next_sequence=1, current_chunk_index=0, oldest_kept_chunk=0))
        BID_CHUNKS.set(context, CURRENT_CHUNK, BidChunk())
        return go_to(AwaitBids, AwaitBidsInput())


# dex:group group-id:bidding group-label:"Bidding"
# dex:explanation text:"Record queued bids, end on the seller's request, or end unsold after 30 quiet days."
class AwaitBids(Step[AwaitBidsInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(BID_CHUNKS.load(CURRENT_CHUNK),))

    def wait_for(self, context: Context, input: AwaitBidsInput) -> Wait:
        if input.end_note is not None:
            return Wait.until(BIDS.at_least(1))
        # A new execution registers a new Timer, so every bid restarts the 30 days.
        return Wait.any_of(
            BIDS.at_least(1), END_REQUESTS.for_one(), Timer.by_duration(INACTIVITY_LIMIT)
        )

    def execute(self, context: Context, input: AwaitBidsInput) -> StepDecision:
        if context.has_timer_fired():
            return go_to(EndUnsold, LotOutcome(outcome="unsold", note=""))
        accepted = BIDS.results(context)
        if not accepted:
            request = END_REQUESTS.results(context)[0]
            return go_to(EndBySeller, request)
        state = LOT_STATE.get(context)
        current = list(BID_CHUNKS.get(context, CURRENT_CHUNK).bids)
        for bid in accepted:
            if len(current) == BIDS_PER_CHUNK:
                # Archive the full chunk and drop the one that falls out of the newest 2,000 bids.
                BID_CHUNKS.set(context, archived_chunk_key(state.current_chunk_index), BidChunk(current))
                dropped_chunk = state.current_chunk_index - KEPT_ARCHIVED_CHUNKS
                if dropped_chunk >= 0:
                    BID_CHUNKS.delete(context, archived_chunk_key(dropped_chunk))
                state = replace(
                    state,
                    current_chunk_index=state.current_chunk_index + 1,
                    oldest_kept_chunk=max(state.oldest_kept_chunk, dropped_chunk + 1),
                )
                current = []
            current.append(RecordedBid(state.next_sequence, bid.bidder, bid.amount_usd))
            state = replace(state, next_sequence=state.next_sequence + 1)
        BID_CHUNKS.set(context, CURRENT_CHUNK, BidChunk(current))
        LOT_STATE.set(context, state)
        if input.end_note is not None:
            return go_to(EndBySeller, EndRequest(note=input.end_note))
        return go_to(AwaitBids, AwaitBidsInput())


# dex:group group-id:end group-label:"End"
# dex:explanation text:"End the lot with the seller's note once every accepted bid is recorded."
class EndBySeller(Step[EndRequest]):
    def execute(self, context: Context, input: EndRequest) -> StepDecision:
        return force_complete_if_channels_empty(
            LotOutcome(outcome="ended-by-seller", note=input.note),
            StepMovement.of(AwaitBids, AwaitBidsInput(end_note=input.note)),
            BIDS,
        )


# dex:group group-id:end group-label:"End"
# dex:explanation text:"End the lot as unsold after 30 days without a bid."
class EndUnsold(Step[LotOutcome]):
    def execute(self, context: Context, input: LotOutcome) -> StepDecision:
        return force_complete_if_channels_empty(
            input, StepMovement.of(AwaitBids, AwaitBidsInput()), BIDS, END_REQUESTS
        )


class InvalidBidError(ValueError):
    """Raised for a bid without a bidder or with an amount that is not positive."""


class AuctionLotFlow(Flow[Lot]):
    def get_steps(self) -> StepList[Lot]:
        return StepList.start_step(OpenLot()).other_steps(AwaitBids(), EndBySeller(), EndUnsold())

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            LOT_STATE, BID_CHUNKS, BIDS, END_REQUESTS
        )

    @rpc()
    def place_bid(self, context: Context, input: BidRequest) -> None:
        """Validates a bid and queues it; no lock, so concurrent bids never conflict."""
        if not input.bidder.strip():
            raise InvalidBidError("a bid needs a bidder")
        if not math.isfinite(input.amount_usd) or input.amount_usd <= 0:
            raise InvalidBidError("a bid amount must be a positive number of US dollars")
        BIDS.publish(context, BidRequest(bidder=input.bidder.strip(), amount_usd=input.amount_usd))

    @rpc()
    def end_auction(self, context: Context, input: EndRequest) -> None:
        """Queues the seller's request to end the auction."""
        END_REQUESTS.publish(context, EndRequest(note=input.note.strip()))

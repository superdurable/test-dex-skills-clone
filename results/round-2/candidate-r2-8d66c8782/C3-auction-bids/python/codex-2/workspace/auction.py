"""One durable Dex Flow per auction; amounts are integer US cents."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, force_complete_if_channels_empty, go_to, rpc)

WINDOW = timedelta(days=30)
PAGE_SIZE = 50
RETENTION = 2000

@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_cents: int
    sequence: int = 0

@dataclass(frozen=True)
class Command:
    kind: str
    bidder: str = ""
    amount_cents: int = 0
    note: str = ""

@dataclass(frozen=True)
class Admission:
    accepted: bool
    reason: str = ""

@dataclass(frozen=True)
class AuctionState:
    status: str = "open"
    end_reason: str = ""
    closing_note: str = ""
    next_sequence: int = 1

@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid]

STATE = Attribute("auction_state", AuctionState)
CHUNKS = AttributeMap("bid_chunks", BidChunk)
COMMANDS = Channel("commands", Command)


def chunk_key(sequence: int) -> str:
    return str((sequence - 1) // PAGE_SIZE)


# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Record queued bids and close on seller request or inactivity."
class RunAuction(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_maps=(CHUNKS,))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(COMMANDS.for_range(at_least=1, at_most=50),
                           Timer.by_duration(WINDOW))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        commands = COMMANDS.results(context)
        closing = state.end_reason
        note = state.closing_note
        next_sequence = state.next_sequence
        for command in commands:
            if command.kind == "bid":
                key = chunk_key(next_sequence)
                chunk = CHUNKS.get(context, key) or BidChunk([])
                CHUNKS.set(context, key, BidChunk([*chunk.bids,
                    Bid(command.bidder, command.amount_cents, next_sequence)]))
                next_sequence += 1
                expired = next_sequence - RETENTION - 1
                if expired > 0:
                    old_key = chunk_key(expired)
                    old_chunk = CHUNKS.get(context, old_key)
                    if old_chunk:
                        remaining = [bid for bid in old_chunk.bids if bid.sequence > expired]
                        if remaining:
                            CHUNKS.set(context, old_key, BidChunk(remaining))
                        else:
                            CHUNKS.delete(context, old_key)
            elif command.kind == "close" and not closing:
                closing, note = "seller", command.note
        if context.has_timer_fired() and not commands and not closing:
            closing = "inactivity"
        if closing:
            STATE.set(context, AuctionState("ended", closing, note, next_sequence))
            return force_complete_if_channels_empty(
                None, StepMovement.of(RunAuction, None), COMMANDS)
        STATE.set(context, AuctionState("open", "", "", next_sequence))
        return go_to(RunAuction, None)


class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.run_auction = RunAuction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.run_auction)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, CHUNKS, COMMANDS)

    @rpc
    def place_bid(self, context: Context, input: Bid) -> RPCResult[Admission]:
        if not isinstance(input.bidder, str) or not input.bidder.strip():
            return RPCResult(Admission(False, "bidder is required"))
        if type(input.amount_cents) is not int or input.amount_cents <= 0:
            return RPCResult(Admission(False, "amount must be positive integer US cents"))
        COMMANDS.publish(context, Command("bid", input.bidder, input.amount_cents))
        return RPCResult(Admission(True))

    @rpc
    def end_auction(self, context: Context, input: str) -> RPCResult[Admission]:
        COMMANDS.publish(context, Command("close", note=input))
        return RPCResult(Admission(True))

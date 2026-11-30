"""One Flow per gym: member directory and check-in log.

Lifecycle: the Flow run is opened when the gym joins the chain and completed
when it leaves. Members and log chunks are Attributes of that run, so they
never exist outside a gym.

State layout
- MEMBERS: AttributeMap, one instance per canonical card number. Lookups read
  one instance; writers lock and load only that instance, so different members
  never contend and two writers of one member conflict (one is told to retry).
- CHECK_INS channel + one consumer Step (inbound event loop): front desks only
  publish; the single consumer assigns sequence numbers and appends.
- LOG_CHUNKS: AttributeMap. "current" is the only mutable chunk; every 100
  entries it is archived under the zero-padded sequence of its first entry.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RPCResult, Step, StepDecision, StepList, StepOptions, Wait, go_to,
    graceful_complete, rpc,
)

PAGE_SIZE = 100
CURRENT = "current"


# ---- shared pure helpers (used by Flow and by the client boundary) ----------
def canonical_card(raw: str) -> str:
    """' abc-12345' and 'ABC-12345' are the same member."""
    return "".join(raw.split()).upper()


def valid_card(card: str) -> bool:
    return bool(card) and "/" not in card


def chunk_key(first_sequence: int) -> str:
    return f"{first_sequence:012d}"


def parse_date(text: str) -> bool:
    try:
        datetime.strptime(text, "%Y-%m-%d")
        return True
    except ValueError:
        return False


# ---- payloads ---------------------------------------------------------------
@dataclass(frozen=True)
class Member:
    card_number: str
    name: str
    tier: str
    waiver_signed_on: str  # YYYY-MM-DD
    belay_certified: bool


@dataclass(frozen=True)
class MemberDraft:
    card_number: str  # already canonical (the client boundary canonicalizes)
    name: str
    tier: str
    waiver_signed_on: str
    belay_certified: bool = False


@dataclass(frozen=True)
class MemberChange:
    card_number: str  # canonical; fields left as None stay unchanged
    name: str | None = None
    tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class MemberOutcome:
    status: str  # registered | updated | already_exists | not_found | invalid
    member: Member | None = None
    detail: str = ""


@dataclass(frozen=True)
class CheckInRequest:
    card_number: str  # canonical
    checked_in_at: str  # ISO-8601, supplied by the front desk


@dataclass(frozen=True)
class CheckInEntry:
    sequence: int
    card_number: str
    checked_in_at: str


@dataclass(frozen=True)
class LogChunk:
    entries: list[CheckInEntry] = field(default_factory=list)


@dataclass(frozen=True)
class LogState:
    next_sequence: int = 0
    archived_count: int = 0  # multiple of PAGE_SIZE; "current" starts here


@dataclass(frozen=True)
class Departure:
    reason: str = "left the chain"


MEMBERS = AttributeMap("members", Member)
LOG_STATE = Attribute("log-state", LogState)
LOG_CHUNKS = AttributeMap("log-chunks", LogChunk)
CHECK_INS = Channel("check-ins", CheckInRequest)
DEPARTURE = Channel("departure", Departure)


# dex:group group-id:log group-label:"Check-in log"
# dex:explanation text:"Append queued check-ins to the log in arrival order; end the gym when it leaves."
class AppendCheckIns(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        # Check-ins are declared first so queued ones are logged before closing.
        return Wait.any_of(CHECK_INS.at_least(1), DEPARTURE.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_map_instances=(LOG_CHUNKS.load(CURRENT),),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        batch = CHECK_INS.results(context)
        leaving = bool(DEPARTURE.results(context))
        if not batch:
            return graceful_complete("closed")
        state = LOG_STATE.get(context) or LogState()
        current = LOG_CHUNKS.get(context, CURRENT) or LogChunk()
        entries = list(current.entries)
        sequence = state.next_sequence
        for request in batch:
            entries.append(CheckInEntry(sequence, request.card_number, request.checked_in_at))
            sequence += 1
        archived = state.archived_count
        while len(entries) >= PAGE_SIZE:  # archive full chunks, immutable from now on
            LOG_CHUNKS.set(context, chunk_key(archived), LogChunk(entries[:PAGE_SIZE]))
            entries = entries[PAGE_SIZE:]
            archived += PAGE_SIZE
        LOG_CHUNKS.set(context, CURRENT, LogChunk(entries))
        LOG_STATE.set(context, LogState(sequence, archived))
        if leaving:
            return graceful_complete("closed")
        return go_to(AppendCheckIns, None)


class GymFlow(Flow[None]):
    def __init__(self) -> None:
        self.append_check_ins = AppendCheckIns()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.append_check_ins)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, LOG_STATE, LOG_CHUNKS, CHECK_INS, DEPARTURE)

    # Invoked with RPCInvokeOptions that lock and load only this member.
    @rpc
    def register_member(self, context: Context, draft: MemberDraft) -> RPCResult[MemberOutcome]:
        problem = _validate(draft.card_number, draft.name, draft.tier, draft.waiver_signed_on)
        if problem:
            return RPCResult(MemberOutcome("invalid", detail=problem))
        if MEMBERS.get(context, draft.card_number) is not None:
            return RPCResult(MemberOutcome("already_exists", MEMBERS.get(context, draft.card_number)))
        member = Member(draft.card_number, draft.name.strip(), draft.tier.strip(),
                        draft.waiver_signed_on, draft.belay_certified)
        MEMBERS.set(context, draft.card_number, member)
        return RPCResult(MemberOutcome("registered", member))

    @rpc
    def update_member(self, context: Context, change: MemberChange) -> RPCResult[MemberOutcome]:
        if not valid_card(change.card_number) or change.card_number != canonical_card(change.card_number):
            return RPCResult(MemberOutcome("invalid", detail="card number not canonical"))
        existing = MEMBERS.get(context, change.card_number)
        if existing is None:
            return RPCResult(MemberOutcome("not_found"))
        updated = Member(
            existing.card_number,
            existing.name if change.name is None else change.name.strip(),
            existing.tier if change.tier is None else change.tier.strip(),
            existing.waiver_signed_on if change.waiver_signed_on is None else change.waiver_signed_on,
            existing.belay_certified if change.belay_certified is None else change.belay_certified,
        )
        problem = _validate(updated.card_number, updated.name, updated.tier, updated.waiver_signed_on)
        if problem:
            return RPCResult(MemberOutcome("invalid", detail=problem))
        MEMBERS.set(context, change.card_number, updated)
        return RPCResult(MemberOutcome("updated", updated))

    @rpc
    def record_check_in(self, context: Context, request: CheckInRequest) -> RPCResult[bool]:
        if not valid_card(request.card_number) or request.card_number != canonical_card(request.card_number):
            return RPCResult(False)
        try:
            datetime.fromisoformat(request.checked_in_at)
        except ValueError:
            return RPCResult(False)
        CHECK_INS.publish(context, request)
        return RPCResult(True)

    @rpc
    def close_gym(self, context: Context, departure: Departure) -> None:
        DEPARTURE.publish(context, departure)


def _validate(card: str, name: str, tier: str, waiver: str) -> str:
    if not valid_card(card) or card != canonical_card(card):
        return "invalid card number"
    if not name.strip() or not tier.strip():
        return "name and tier are required"
    if not parse_date(waiver):
        return "waiver date must be YYYY-MM-DD"
    return ""

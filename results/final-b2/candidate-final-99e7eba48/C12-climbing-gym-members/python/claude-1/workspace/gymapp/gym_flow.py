"""One Dex Flow per gym: member directory + check-in log.

Directory: AttributeMap "members", one instance per normalized card number.
  Lookup/update loads and locks only that instance; other members are untouched.
Check-in log: Channel (front desks publish) -> one writer Step appends to a
  sequentially chunked AttributeMap of 100 entries per chunk.
Gym lifecycle: Flow open == gym is in the chain; closing the Flow closes both.
"""
from dataclasses import dataclass, field, replace
from datetime import date, datetime

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, Wait, force_complete_if_channels_empty,
    go_to, rpc,
)

PAGE_SIZE = 100
CURRENT = "current"
TOKEN_WIDTH = 12
TIERS = ("day-pass", "standard", "premium")


def normalize_card(raw: str) -> str:
    """Case-insensitive, whitespace-insensitive card key; '' if invalid."""
    key = "".join(raw.split()).upper()
    return "" if "/" in key else key


@dataclass(frozen=True)
class GymOpening:
    gym_id: str
    gym_name: str


@dataclass(frozen=True)
class Member:
    card_number: str
    name: str
    tier: str
    waiver_signed_on: str  # ISO date, "" when not signed
    belay_certified: bool


@dataclass(frozen=True)
class RegisterMember:
    card_number: str
    name: str
    tier: str
    waiver_signed_on: str = ""
    belay_certified: bool = False


@dataclass(frozen=True)
class UpdateMember:
    card_number: str
    name: str | None = None
    tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class MemberResult:
    status: str  # ok | not_found | already_exists | invalid | gym_closing
    member: Member | None = None
    detail: str = ""


@dataclass(frozen=True)
class CheckIn:
    card_number: str
    at: str  # ISO-8601 time supplied by the front desk
    sequence: int = 0


@dataclass(frozen=True)
class CheckInRequest:
    card_number: str
    at: str


@dataclass(frozen=True)
class CheckInChunk:
    entries: list[CheckIn] = field(default_factory=list)  # oldest -> newest
    older_token: str = ""  # token of the previous (archived) chunk, "" if none


@dataclass(frozen=True)
class LogState:
    next_sequence: int = 0
    current_first_sequence: int = 0


MEMBERS = AttributeMap("members", Member)
CHUNKS = AttributeMap("checkin-chunks", CheckInChunk)
LOG_STATE = Attribute("checkin-log-state", LogState)
GYM_STATUS = Attribute("gym-status", str)  # "open" | "closing"
CHECKINS = Channel("checkins", CheckIn)
CLOSE = Channel("close-gym", bool)


def chunk_token(first_sequence: int) -> str:
    return str(first_sequence).zfill(TOKEN_WIDTH)


def valid_token(token: str) -> bool:
    return token == CURRENT or (len(token) == TOKEN_WIDTH and token.isdigit())


def _valid_date(value: str) -> bool:
    if value == "":
        return True
    try:
        date.fromisoformat(value)
        return True
    except ValueError:
        return False


# dex:group group-id:log label:"Check-in log"
# dex:explanation text:"Append queued check-ins to the gym's chunked log and close the gym when asked."
class AppendCheckIns(Step[GymOpening]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load(CURRENT),))

    def wait_for(self, context: Context, input: GymOpening) -> Wait:
        # CHECKINS first so queued check-ins win over the close signal.
        return Wait.any_of(CHECKINS.at_least(1), CLOSE.for_one())

    def execute(self, context: Context, input: GymOpening) -> StepDecision:
        entries = CHECKINS.results(context)
        if entries:
            state = LOG_STATE.get(context) or LogState()
            current = CHUNKS.get(context, CURRENT) or CheckInChunk()
            seq, first = state.next_sequence, state.current_first_sequence
            for entry in entries:
                current = replace(current, entries=[*current.entries, replace(entry, sequence=seq)])
                seq += 1
                if len(current.entries) >= PAGE_SIZE:
                    token = chunk_token(first)
                    CHUNKS.set(context, token, current)  # archived, immutable
                    current = CheckInChunk(older_token=token)
                    first = seq
            CHUNKS.set(context, CURRENT, current)
            LOG_STATE.set(context, LogState(seq, first))
        if GYM_STATUS.get(context) == "closing":
            # Complete only if no check-in was accepted meanwhile.
            return force_complete_if_channels_empty(
                "closed", StepMovement.of(AppendCheckIns, input), CHECKINS
            )
        return go_to(AppendCheckIns, input)


class GymFlow(Flow[GymOpening]):
    def __init__(self) -> None:
        self.append_check_ins = AppendCheckIns()

    def get_steps(self) -> StepList[GymOpening]:
        return StepList.start_step(self.append_check_ins)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, CHUNKS, LOG_STATE, GYM_STATUS, CHECKINS, CLOSE)

    # Per-call options (lock + load of the one member instance) are passed by
    # GymService, which derives the key with normalize_card.
    @rpc
    def register_member(self, context: Context, request: RegisterMember) -> RPCResult[MemberResult]:
        key = normalize_card(request.card_number)
        if GYM_STATUS.get(context) == "closing":
            return RPCResult(MemberResult("gym_closing"))
        if not key or not request.name.strip() or request.tier not in TIERS \
                or not _valid_date(request.waiver_signed_on):
            return RPCResult(MemberResult("invalid", detail="card, name, tier or waiver date"))
        if MEMBERS.get(context, key) is not None:
            return RPCResult(MemberResult("already_exists"))
        member = Member(key, request.name.strip(), request.tier,
                        request.waiver_signed_on, request.belay_certified)
        MEMBERS.set(context, key, member)
        return RPCResult(MemberResult("ok", member))

    @rpc
    def update_member(self, context: Context, request: UpdateMember) -> RPCResult[MemberResult]:
        key = normalize_card(request.card_number)
        if not key:
            return RPCResult(MemberResult("invalid", detail="card"))
        if GYM_STATUS.get(context) == "closing":
            return RPCResult(MemberResult("gym_closing"))
        current = MEMBERS.get(context, key)
        if current is None:
            return RPCResult(MemberResult("not_found"))
        if (request.tier is not None and request.tier not in TIERS) \
                or (request.name is not None and not request.name.strip()) \
                or (request.waiver_signed_on is not None and not _valid_date(request.waiver_signed_on)):
            return RPCResult(MemberResult("invalid"))
        updated = Member(
            key,
            current.name if request.name is None else request.name.strip(),
            current.tier if request.tier is None else request.tier,
            current.waiver_signed_on if request.waiver_signed_on is None else request.waiver_signed_on,
            current.belay_certified if request.belay_certified is None else request.belay_certified,
        )
        MEMBERS.set(context, key, updated)
        return RPCResult(MemberResult("ok", updated))

    @rpc
    def record_check_in(self, context: Context, request: CheckInRequest) -> RPCResult[str]:
        key = normalize_card(request.card_number)
        try:
            datetime.fromisoformat(request.at)
        except ValueError:
            return RPCResult("invalid")
        if not key:
            return RPCResult("invalid")
        if GYM_STATUS.get(context) == "closing":
            return RPCResult("gym_closing")
        CHECKINS.publish(context, CheckIn(key, request.at))
        return RPCResult("accepted")

    @rpc
    def close_gym(self, context: Context) -> RPCResult[str]:
        if GYM_STATUS.get(context) != "closing":
            GYM_STATUS.set(context, "closing")
            CLOSE.publish(context, True)
        return RPCResult("closing")

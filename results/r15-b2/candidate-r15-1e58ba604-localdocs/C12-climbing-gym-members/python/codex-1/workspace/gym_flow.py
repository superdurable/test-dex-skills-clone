"""Durable directory and check-in log for a single gym enrollment."""

from base64 import urlsafe_b64encode
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from enum import Enum

from dex import (
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    Wait,
    graceful_complete,
    rpc,
)


PAGE_SIZE = 100
OPEN_CHUNK = "open"


def canonical_card(card_number: str) -> str:
    card = "".join(card_number.split()).upper()
    if not card or not card.isprintable() or len(card.encode("utf-8")) > 64:
        raise ValueError("Card number must contain 1 to 64 printable UTF-8 bytes")
    return card


def member_key(card_number: str) -> str:
    return urlsafe_b64encode(canonical_card(card_number).encode("utf-8")).decode("ascii")


def member_field(value: str, label: str, maximum_bytes: int) -> str:
    value = value.strip()
    if not value or not value.isprintable() or len(value.encode("utf-8")) > maximum_bytes:
        raise ValueError(f"{label} must contain 1 to {maximum_bytes} printable UTF-8 bytes")
    return value


def waiver_date(value: str) -> str:
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("Waiver date must use YYYY-MM-DD")
    return value


@dataclass(frozen=True)
class Member:
    card_number: str
    name: str
    tier: str
    waiver_signed_on: str
    belay_certified: bool


@dataclass(frozen=True)
class MemberPatch:
    card_number: str
    name: str | None = None
    tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None


class MemberChangeStatus(str, Enum):
    SAVED = "saved"
    ALREADY_REGISTERED = "already_registered"
    NOT_FOUND = "not_found"


@dataclass(frozen=True)
class MemberChange:
    status: MemberChangeStatus
    member: Member | None = None


@dataclass(frozen=True)
class CheckIn:
    sequence: int
    card_number: str
    time: str


@dataclass(frozen=True)
class LogTail:
    sequence: int
    time: str


@dataclass(frozen=True)
class PageCursor:
    run_id: str
    end_sequence: int


@dataclass(frozen=True)
class CheckInPage:
    entries: list[CheckIn]
    cursor: PageCursor
    older: PageCursor | None


def chunk_numbers(end_sequence: int) -> range:
    """Return the chunk numbers intersecting a page ending at this sequence."""
    if end_sequence == 0:
        return range(0)
    first_sequence = max(1, end_sequence - PAGE_SIZE + 1)
    first_chunk = (first_sequence - 1) // PAGE_SIZE
    last_chunk = (end_sequence - 1) // PAGE_SIZE
    return range(first_chunk, last_chunk + 1)


MEMBERS = AttributeMap("members", Member)
CHECK_INS = AttributeMap("check-ins", list[CheckIn])
LOG_TAIL = Attribute("log-tail", LogTail)
LEAVING = Attribute("leaving", bool)
LEAVE_REQUESTS = Channel("leave-requests", bool)


# dex:group group-id:gym-membership group-label:"Gym enrollment"
# dex:explanation text:"Keep the directory and log open until the gym leaves the chain."
class AwaitGymDeparture(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(LEAVE_REQUESTS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete()


class ClimbingGym(Flow[None]):
    def __init__(self) -> None:
        self.await_departure = AwaitGymDeparture()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_departure)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, CHECK_INS, LOG_TAIL, LEAVING, LEAVE_REQUESTS)

    @rpc(lock_attributes=(LEAVING.lock(),))
    def leave_chain(self, context: Context) -> RPCResult[bool]:
        if not LEAVING.get(context):
            LEAVING.set(context, True)
            LEAVE_REQUESTS.publish(context, True)
        return RPCResult(True)

    @rpc(is_transactional=True)
    def register_member(self, context: Context, input: Member) -> RPCResult[MemberChange]:
        card = canonical_card(input.card_number)
        key = member_key(card)
        if MEMBERS.get(context, key) is not None:
            return RPCResult(MemberChange(MemberChangeStatus.ALREADY_REGISTERED))

        member = Member(
            card_number=card,
            name=member_field(input.name, "Name", 256),
            tier=member_field(input.tier, "Tier", 64),
            waiver_signed_on=waiver_date(input.waiver_signed_on),
            belay_certified=input.belay_certified,
        )
        MEMBERS.set(context, key, member)
        return RPCResult(MemberChange(MemberChangeStatus.SAVED, member))

    @rpc(is_transactional=True)
    def lookup_member(self, context: Context, input: str) -> RPCResult[Member | None]:
        return RPCResult(MEMBERS.get(context, member_key(input)))

    @rpc(is_transactional=True)
    def update_member(self, context: Context, input: MemberPatch) -> RPCResult[MemberChange]:
        key = member_key(input.card_number)
        member = MEMBERS.get(context, key)
        if member is None:
            return RPCResult(MemberChange(MemberChangeStatus.NOT_FOUND))

        updated = replace(
            member,
            name=member.name if input.name is None else member_field(input.name, "Name", 256),
            tier=member.tier if input.tier is None else member_field(input.tier, "Tier", 64),
            waiver_signed_on=(
                member.waiver_signed_on
                if input.waiver_signed_on is None
                else waiver_date(input.waiver_signed_on)
            ),
            belay_certified=(
                member.belay_certified if input.belay_certified is None else input.belay_certified
            ),
        )
        MEMBERS.set(context, key, updated)
        return RPCResult(MemberChange(MemberChangeStatus.SAVED, updated))

    @rpc(
        lock_attributes=(LOG_TAIL.lock(),),
        load_attribute_map_instances=(CHECK_INS.load(OPEN_CHUNK),),
    )
    def record_check_in(self, context: Context, input: str) -> RPCResult[CheckIn]:
        tail = LOG_TAIL.get(context)
        sequence = 1 if tail is None else tail.sequence + 1
        now = datetime.now(UTC).isoformat(timespec="microseconds")
        time = now if tail is None else max(tail.time, now)
        entry = CheckIn(sequence, canonical_card(input), time)

        chunk = [*(CHECK_INS.get(context, OPEN_CHUNK) or ()), entry]
        if len(chunk) == PAGE_SIZE:
            CHECK_INS.set(context, str((sequence - 1) // PAGE_SIZE), chunk)
            CHECK_INS.delete(context, OPEN_CHUNK)
        else:
            CHECK_INS.set(context, OPEN_CHUNK, chunk)
        LOG_TAIL.set(context, LogTail(sequence, time))
        return RPCResult(entry)

    @rpc(is_transactional=True)
    def newest_cursor(self, context: Context) -> RPCResult[PageCursor]:
        tail = LOG_TAIL.get(context)
        return RPCResult(PageCursor(context.run_id, 0 if tail is None else tail.sequence))

    @rpc(
        is_transactional=True,
        load_attribute_map_instances=(CHECK_INS.load(OPEN_CHUNK),),
    )
    def read_check_ins(self, context: Context, input: PageCursor) -> RPCResult[CheckInPage]:
        tail = LOG_TAIL.get(context)
        count = 0 if tail is None else tail.sequence
        if input.run_id != context.run_id or not 0 <= input.end_sequence <= count:
            raise ValueError("Check-in page cursor does not match this gym run")

        entries = []
        for number in chunk_numbers(input.end_sequence):
            key = OPEN_CHUNK if number == count // PAGE_SIZE else str(number)
            chunk = CHECK_INS.get(context, key)
            if chunk is None:
                raise RuntimeError(f"Missing check-in chunk {key}")
            entries.extend(chunk)

        oldest_boundary = max(0, input.end_sequence - PAGE_SIZE)
        page = [
            entry for entry in reversed(entries)
            if oldest_boundary < entry.sequence <= input.end_sequence
        ]
        older = PageCursor(context.run_id, oldest_boundary) if oldest_boundary else None
        return RPCResult(CheckInPage(page, input, older))


GYM_FLOW = ClimbingGym()

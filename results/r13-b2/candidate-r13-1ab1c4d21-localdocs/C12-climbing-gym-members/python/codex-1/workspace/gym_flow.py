"""Dex process and persistence schema for a climbing gym."""

from base64 import urlsafe_b64encode
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta, timezone

from dex import (
    Attribute,
    AttributeMap,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    Wait,
    graceful_complete,
    graceful_completion_requested,
    rpc,
)

PAGE_SIZE = 100
CURRENT_CHUNK = "current"
RPC_TIMEOUT = timedelta(seconds=10)


def normalize_card(card_number: str) -> str:
    canonical = "".join(card_number.split()).upper()
    if not canonical or not canonical.isprintable() or len(canonical.encode()) > 64:
        raise ValueError("Card number must be printable and 1–64 UTF-8 bytes after normalization.")
    return canonical


def member_key(card_number: str) -> str:
    return urlsafe_b64encode(normalize_card(card_number).encode()).decode("ascii")


def validate_member(member: "Member") -> None:
    if not member.name.strip() or len(member.name.encode()) > 256:
        raise ValueError("Name must be nonblank and at most 256 UTF-8 bytes.")
    if not member.membership_tier.strip() or len(member.membership_tier.encode()) > 128:
        raise ValueError("Tier must be nonblank and at most 128 UTF-8 bytes.")
    if date.fromisoformat(member.waiver_signed_on).isoformat() != member.waiver_signed_on:
        raise ValueError("Waiver date must use YYYY-MM-DD.")
    if type(member.belay_certified) is not bool:
        raise ValueError("Belay certification must be a boolean.")


@dataclass(frozen=True)
class Member:
    card_number: str
    name: str
    membership_tier: str
    waiver_signed_on: str
    belay_certified: bool


@dataclass(frozen=True)
class MemberEdit:
    card_number: str
    name: str | None = None
    membership_tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None

    def changes(self) -> dict[str, str | bool]:
        changes = {
            field: value
            for field, value in (
                ("name", self.name),
                ("membership_tier", self.membership_tier),
                ("waiver_signed_on", self.waiver_signed_on),
                ("belay_certified", self.belay_certified),
            )
            if value is not None
        }
        if not changes:
            raise ValueError("Supply at least one member field to update.")
        if self.belay_certified is not None and type(self.belay_certified) is not bool:
            raise ValueError("Belay certification must be a boolean.")
        for value in (self.name, self.membership_tier, self.waiver_signed_on):
            if value is not None and not isinstance(value, str):
                raise ValueError("Name, tier, and waiver date must be strings.")
        return changes


@dataclass(frozen=True)
class CheckIn:
    card_number: str
    checked_in_at: datetime


@dataclass(frozen=True)
class LogPosition:
    run_id: str
    end: int

    def token(self) -> str:
        return f"{self.run_id}:{self.end}"

    @classmethod
    def from_token(cls, token: str) -> "LogPosition":
        run_id, separator, end = token.rpartition(":")
        if (
            not separator or not run_id or len(end) > 19
            or not end.isascii() or not end.isdecimal() or int(end) >= 1 << 63
        ):
            raise ValueError("Invalid check-in page token.")
        return cls(run_id, int(end))


@dataclass(frozen=True)
class CheckInPage:
    entries: list[CheckIn]
    page_token: str
    next_page_token: str | None


MEMBERS = AttributeMap("members", Member)
LOG_SIZE = Attribute("log-size", int)
LOG_CHUNKS = AttributeMap("log-chunks", list[CheckIn])


def chunk_index(sequence: int) -> int:
    return (sequence - 1) // PAGE_SIZE


def page_start(end: int) -> int:
    return max(1, end - PAGE_SIZE + 1)


# dex:group group-id:gym group-label:"Gym enrollment"
# dex:explanation text:"Keep the gym's directory and check-in log open until the gym leaves."
class AwaitGymDeparture(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(graceful_completion_requested())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete()


class Gym(Flow[None]):
    def __init__(self) -> None:
        self.await_departure = AwaitGymDeparture()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_departure)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, LOG_SIZE, LOG_CHUNKS)

    # The controller selects the exact member instance to load for reads,
    # and adds the same instance's lock for registration and updates.
    @rpc(is_transactional=True, timeout=RPC_TIMEOUT)
    def register_member(self, context: Context, input: Member) -> RPCResult[Member | None]:
        member = replace(input, card_number=normalize_card(input.card_number))
        validate_member(member)
        key = member_key(member.card_number)
        if MEMBERS.get(context, key) is not None:
            return RPCResult(None)
        MEMBERS.set(context, key, member)
        return RPCResult(member)

    @rpc(is_transactional=True, timeout=RPC_TIMEOUT)
    def get_member(self, context: Context, card_number: str) -> RPCResult[Member | None]:
        return RPCResult(MEMBERS.get(context, member_key(card_number)))

    @rpc(is_transactional=True, timeout=RPC_TIMEOUT)
    def update_member(self, context: Context, input: MemberEdit) -> RPCResult[Member | None]:
        key = member_key(input.card_number)
        member = MEMBERS.get(context, key)
        if member is None:
            return RPCResult(None)
        updated = replace(member, **input.changes())
        validate_member(updated)
        MEMBERS.set(context, key, updated)
        return RPCResult(updated)

    @rpc(
        lock_attributes=(LOG_SIZE.lock(),),
        load_attribute_map_instances=(LOG_CHUNKS.load(CURRENT_CHUNK),),
        timeout=RPC_TIMEOUT,
    )
    def check_in(self, context: Context, card_number: str) -> RPCResult[CheckIn | None]:
        canonical = normalize_card(card_number)
        if MEMBERS.get(context, member_key(canonical)) is None:
            return RPCResult(None)

        size = LOG_SIZE.get(context)
        current = LOG_CHUNKS.get(context, CURRENT_CHUNK) or []
        checked_in_at = datetime.now(timezone.utc)
        if current:
            checked_in_at = max(checked_in_at, current[-1].checked_in_at)
        if len(current) == PAGE_SIZE:
            # Archive the full chunk and publish its successor in one commit.
            LOG_CHUNKS.set(context, str(chunk_index(size)), current)
            current = []

        entry = CheckIn(canonical, checked_in_at)
        LOG_CHUNKS.set(context, CURRENT_CHUNK, [*current, entry])
        LOG_SIZE.set(context, size + 1)
        return RPCResult(entry)

    @rpc(is_transactional=True, timeout=RPC_TIMEOUT)
    def get_log_position(self, context: Context) -> RPCResult[LogPosition]:
        return RPCResult(LogPosition(context.run_id, LOG_SIZE.get(context)))

    @rpc(
        is_transactional=True,
        load_attribute_map_instances=(LOG_CHUNKS.load(CURRENT_CHUNK),),
        timeout=RPC_TIMEOUT,
    )
    def get_checkin_page(self, context: Context, end: int) -> RPCResult[CheckInPage]:
        size = LOG_SIZE.get(context)
        if not 0 <= end <= size:
            raise ValueError("Check-in page cursor is outside the log.")
        cursor = LogPosition(context.run_id, end).token()
        if end == 0:
            return RPCResult(CheckInPage([], cursor, None))

        start = page_start(end)
        entries: list[CheckIn] = []
        for index in range(chunk_index(start), chunk_index(end) + 1):
            key = CURRENT_CHUNK if index == chunk_index(size) else str(index)
            chunk = LOG_CHUNKS.get(context, key)
            if chunk is None:
                raise RuntimeError("Check-in log chunk is missing.")
            preceding = index * PAGE_SIZE
            entries.extend(chunk[max(start - preceding - 1, 0) : end - preceding])

        older = LogPosition(context.run_id, start - 1).token() if start > 1 else None
        return RPCResult(CheckInPage(list(reversed(entries)), cursor, older))

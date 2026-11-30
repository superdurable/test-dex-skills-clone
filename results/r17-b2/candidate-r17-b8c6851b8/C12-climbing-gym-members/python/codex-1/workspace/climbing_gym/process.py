from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from hashlib import sha256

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
    force_complete,
    graceful_completion_requested,
    rpc,
)


@dataclass(frozen=True)
class Member:
    card_number: str
    name: str
    tier: str
    waiver_signed_on: str
    belay_certified: bool


@dataclass(frozen=True)
class MemberUpdate:
    card_number: str
    name: str | None = None
    tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class CheckIn:
    card_number: str
    checked_in_at: str


@dataclass(frozen=True)
class LogHead:
    count: int
    last_timestamp: str


def bounded_text(value: str, label: str, byte_limit: int) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be text")
    value = value.strip()
    if not value or len(value.encode("utf-8")) > byte_limit:
        raise ValueError(f"{label} must be 1 to {byte_limit} UTF-8 bytes")
    return value


def canonical_card(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("Card number must be text")
    return bounded_text("".join(value.split()).upper(), "Card number", 64)


def card_key(card_number: str) -> str:
    return sha256(canonical_card(card_number).encode("utf-8")).hexdigest()


def validated_member(member: Member) -> Member:
    if not isinstance(member.belay_certified, bool):
        raise ValueError("Belay certification must be a boolean")
    return Member(
        card_number=canonical_card(member.card_number),
        name=bounded_text(member.name, "Name", 256),
        tier=bounded_text(member.tier, "Tier", 64),
        waiver_signed_on=date.fromisoformat(member.waiver_signed_on).isoformat(),
        belay_certified=member.belay_certified,
    )


PAGE_SIZE = 100
CURRENT_CHUNK = "current"
MEMBERS = AttributeMap("members", Member)
LOG_HEAD = Attribute("log-head", LogHead, writes_require_lock=True)
CHECK_INS = AttributeMap("check-ins", list[CheckIn], writes_require_lock=LOG_HEAD)


# dex:group group-id:operation group-label:"Gym operation"
# dex:explanation text:"Keep the gym open until the chain requests closure."
class OperateGym(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(graceful_completion_requested())

    def execute(self, context: Context, input: None) -> StepDecision:
        return force_complete()


class GymFlow(Flow[None]):
    def __init__(self) -> None:
        self.operate_gym = OperateGym()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.operate_gym)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, LOG_HEAD, CHECK_INS)

    # The controller supplies the same exact-instance load and lock for both
    # member writes. This SDK release checks static lock declarations only.
    @rpc(is_transactional=True)
    def register_member(self, context: Context, input: Member) -> RPCResult[Member | None]:
        member = validated_member(input)
        key = card_key(member.card_number)
        if MEMBERS.get(context, key) is not None:
            return RPCResult(None)
        MEMBERS.set(context, key, member)
        return RPCResult(member)

    @rpc(is_transactional=True)
    def update_member(self, context: Context, input: MemberUpdate) -> RPCResult[Member | None]:
        key = card_key(input.card_number)
        current = MEMBERS.get(context, key)
        if current is None:
            return RPCResult(None)
        member = validated_member(replace(
            current,
            name=current.name if input.name is None else input.name,
            tier=current.tier if input.tier is None else input.tier,
            waiver_signed_on=(
                current.waiver_signed_on if input.waiver_signed_on is None else input.waiver_signed_on
            ),
            belay_certified=(
                current.belay_certified if input.belay_certified is None else input.belay_certified
            ),
        ))
        if member != current:
            MEMBERS.set(context, key, member)
        return RPCResult(member)

    @rpc(
        lock_attributes=(LOG_HEAD.lock(),),
        load_attribute_map_instances=(CHECK_INS.load(CURRENT_CHUNK),),
    )
    def record_check_in(self, context: Context, input: str) -> RPCResult[CheckIn]:
        card = canonical_card(input)
        head = LOG_HEAD.get(context) or LogHead(0, "")
        timestamp = max(datetime.now(UTC).isoformat(timespec="microseconds"), head.last_timestamp)
        entry = CheckIn(card, timestamp)
        chunk = [*(CHECK_INS.get(context, CURRENT_CHUNK) or []), entry]
        if len(chunk) == PAGE_SIZE:
            CHECK_INS.set(context, str(head.count // PAGE_SIZE), chunk)
            CHECK_INS.delete(context, CURRENT_CHUNK)
        else:
            CHECK_INS.set(context, CURRENT_CHUNK, chunk)
        LOG_HEAD.set(context, LogHead(head.count + 1, timestamp))
        return RPCResult(entry)

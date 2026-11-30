from dataclasses import dataclass
from datetime import date, datetime
import hashlib

from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepOptions, Wait,
                 force_complete_if_channels_empty, go_to, rpc, StepMovement)

PAGE_SIZE = 100


def canonical_card(card: str) -> str:
    result = card.strip().upper()
    if not result or '/' in result:
        raise ValueError('card number must be nonempty and contain no slash')
    return result


def member_key(card: str) -> str:
    return hashlib.sha256(canonical_card(card).encode('utf-8')).hexdigest()


def chunk_key(index: int) -> str:
    return f'{index:020d}'


@dataclass(frozen=True)
class Member:
    card: str
    name: str
    tier: str
    waiver_signed: str
    belay_certified: bool
    revision: int = 0


@dataclass(frozen=True)
class MemberWrite:
    member: Member
    expected_revision: int  # 0 means create; updates must match the read revision


@dataclass(frozen=True)
class WriteResult:
    ok: bool
    member: Member | None
    reason: str = ''


@dataclass(frozen=True)
class CheckIn:
    card: str
    time: str


@dataclass(frozen=True)
class LogChunk:
    entries: list[CheckIn]


@dataclass(frozen=True)
class LogPage:
    entries: list[CheckIn]
    next_token: str | None
    page_token: str


MEMBERS = AttributeMap('members', Member)
CHUNKS = AttributeMap('check-in-chunks', LogChunk)
COUNT = Attribute('check-in-count', int)
CLOSING = Attribute('closing', bool)
CHECK_INS = Channel('check-ins', CheckIn)


# dex:group group-id:log group-label:"Check-in log"
# dex:explanation text:"Record queued check-ins in bounded durable chunks."
class RecordCheckIns(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load('current'),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CHECK_INS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        entry = CHECK_INS.results(context)[0]
        count = COUNT.get(context) or 0
        current = CHUNKS.get(context, 'current') or LogChunk([])
        entries = [*current.entries, entry]
        count += 1
        if len(entries) == PAGE_SIZE:
            CHUNKS.set(context, chunk_key((count - 1) // PAGE_SIZE), LogChunk(entries))
            entries = []
        CHUNKS.set(context, 'current', LogChunk(entries))
        COUNT.set(context, count)
        return go_to(RecordCheckIns, None)


# dex:group group-id:close group-label:"Gym closure"
# dex:explanation text:"Drain accepted check-ins before closing the gym."
class CloseGym(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return force_complete_if_channels_empty('closed', StepMovement.of(CloseGym, None), CHECK_INS)


class GymFlow(Flow[None]):
    def __init__(self) -> None:
        self.record = RecordCheckIns()
        self.close = CloseGym()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.record).other_steps(self.close)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, CHUNKS, COUNT, CLOSING, CHECK_INS)

    @rpc()
    def put_member(self, context: Context, input: MemberWrite) -> RPCResult[WriteResult]:
        m = input.member
        card = canonical_card(m.card)
        if not m.name.strip() or not m.tier.strip():
            raise ValueError('name and tier are required')
        date.fromisoformat(m.waiver_signed)
        key = member_key(card)
        previous = MEMBERS.get(context, key)
        if previous is not None and previous.card != card:
            raise ValueError('card hash collision')
        revision = previous.revision if previous else 0
        if revision != input.expected_revision:
            return RPCResult(WriteResult(False, previous, 'revision conflict'))
        updated = Member(card, m.name, m.tier, m.waiver_signed, m.belay_certified, revision + 1)
        MEMBERS.set(context, key, updated)
        return RPCResult(WriteResult(True, updated))

    @rpc()
    def get_member(self, context: Context, input: str) -> RPCResult[Member | None]:
        card = canonical_card(input)
        result = MEMBERS.get(context, member_key(card))
        if result is not None and result.card != card:
            raise ValueError('card hash collision')
        return RPCResult(result)

    @rpc(lock_attributes=(CLOSING.lock(),))
    def add_check_in(self, context: Context, input: CheckIn) -> RPCResult[bool]:
        if CLOSING.get(context):
            return RPCResult(False)
        card = canonical_card(input.card)
        parsed = datetime.fromisoformat(input.time.replace('Z', '+00:00'))
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            raise ValueError('check-in time requires a timezone')
        CHECK_INS.publish(context, CheckIn(card, input.time))
        return RPCResult(True)

    @rpc(lock_attributes=(CLOSING.lock(),))
    def close_gym(self, context: Context) -> RPCResult[bool]:
        if CLOSING.get(context):
            return RPCResult(False)
        CLOSING.set(context, True)
        return RPCResult(True, next_steps=(StepMovement.of(CloseGym, None),))

    @rpc()
    def get_log_count(self, context: Context) -> RPCResult[int]:
        return RPCResult(COUNT.get(context) or 0)

    @rpc(load_attribute_map_instances=(CHUNKS.load('current'),))
    def get_log_page(self, context: Context, input: int) -> RPCResult[LogPage]:
        end = input
        count = COUNT.get(context) or 0
        if end < 0 or end > count:
            raise ValueError('invalid page token')
        start = max(0, end - PAGE_SIZE)
        entries = []
        for seq in range(start, end):
            index = seq // PAGE_SIZE
            if index == count // PAGE_SIZE:
                chunk = CHUNKS.get(context, 'current')
            else:
                chunk = CHUNKS.get(context, chunk_key(index))
            if chunk is None or seq % PAGE_SIZE >= len(chunk.entries):
                raise ValueError('missing log chunk')
            entries.append(chunk.entries[seq % PAGE_SIZE])
        return RPCResult(LogPage(list(reversed(entries)), str(start) if start else None, str(end)))

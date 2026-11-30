from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Wait, force_complete_if_channels_empty, go_to, rpc)

PAGE_SIZE = 100

@dataclass
class Member:
    card: str
    name: str
    tier: str
    waiver_date: str
    belay_certified: bool
    revision: int = 0

@dataclass
class CheckIn:
    card: str
    time: str

@dataclass
class LogEntry:
    sequence: int
    card: str
    time: str

@dataclass
class LogChunk:
    entries: list[LogEntry]

@dataclass
class LogHead:
    next_sequence: int = 1

@dataclass
class PageRequest:
    end: int

@dataclass
class Page:
    token: int
    entries: list[LogEntry]
    next_token: int

MEMBERS = AttributeMap('members-v1', Member)
CHUNKS = AttributeMap('checkin-chunks-v1', LogChunk)
HEAD = Attribute('checkin-head', LogHead)
CHECKINS = Channel('checkins', CheckIn)
CLOSE = Channel('close', bool)


def canonical(card: str) -> str:
    card = card.strip().upper()
    if not card or not card.isascii():
        raise ValueError('card must be nonempty ASCII')
    return card


def partition(card: str) -> str:
    return 'card-' + canonical(card).encode('ascii').hex()


def chunk_key(sequence: int) -> str:
    return f'{((sequence - 1) // PAGE_SIZE) * PAGE_SIZE + 1:020d}'


# dex:group group-id:log group-label:"Check-in log"
# dex:explanation text:"Append accepted check-ins in order and close after draining the queue."
class ProcessCheckIns(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load('current'),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(CHECKINS.for_one(), CLOSE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        messages = CHECKINS.results(context)
        if messages:
            head = HEAD.get(context) or LogHead()
            try:
                chunk = CHUNKS.get(context, 'current') or LogChunk([])
            except KeyError:
                chunk = LogChunk([])
            item = messages[0]
            chunk.entries.append(LogEntry(head.next_sequence, item.card, item.time))
            head.next_sequence += 1
            if len(chunk.entries) == PAGE_SIZE:
                CHUNKS.set(context, chunk_key(chunk.entries[0].sequence), chunk)
                chunk = LogChunk([])
            CHUNKS.set(context, 'current', chunk)
            HEAD.set(context, head)
            return go_to(ProcessCheckIns, None)
        return force_complete_if_channels_empty('closed', StepMovement.of(DrainCheckIns, None), CHECKINS)


# dex:group group-id:log group-label:"Check-in log"
# dex:explanation text:"Finish accepted check-ins before closing the gym."
class DrainCheckIns(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load('current'),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CHECKINS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        head = HEAD.get(context) or LogHead()
        chunk = CHUNKS.get(context, 'current') or LogChunk([])
        item = CHECKINS.results(context)[0]
        chunk.entries.append(LogEntry(head.next_sequence, item.card, item.time))
        head.next_sequence += 1
        if len(chunk.entries) == PAGE_SIZE:
            CHUNKS.set(context, chunk_key(chunk.entries[0].sequence), chunk)
            chunk = LogChunk([])
        CHUNKS.set(context, 'current', chunk)
        HEAD.set(context, head)
        return force_complete_if_channels_empty('closed', StepMovement.of(DrainCheckIns, None), CHECKINS)


class GymFlow(Flow[None]):
    def __init__(self) -> None:
        self.process = ProcessCheckIns()
        self.drain = DrainCheckIns()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.process).other_steps(self.drain)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, CHUNKS, HEAD, CHECKINS, CLOSE)

    @rpc
    def save_member(self, context: Context, input: Member) -> RPCResult[Member]:
        card = canonical(input.card)
        if not input.name.strip() or not input.tier.strip():
            raise ValueError('name and tier are required')
        datetime.strptime(input.waiver_date, '%Y-%m-%d')
        key = partition(card)
        old = MEMBERS.get(context, key)
        if input.revision != (old.revision if old else 0):
            raise ValueError('member revision conflict; read and retry')
        member = Member(card, input.name, input.tier, input.waiver_date,
                        input.belay_certified, input.revision + 1)
        MEMBERS.set(context, key, member)
        return RPCResult(member)

    @rpc
    def get_member(self, context: Context, input: str) -> RPCResult[Member | None]:
        card = canonical(input)
        return RPCResult(MEMBERS.get(context, partition(card)))

    @rpc
    def add_checkin(self, context: Context, input: CheckIn) -> RPCResult[bool]:
        card = canonical(input.card)
        parsed = datetime.fromisoformat(input.time.replace('Z', '+00:00'))
        if parsed.utcoffset() is None:
            raise ValueError('check-in time must have a UTC offset')
        CHECKINS.publish(context, CheckIn(card, input.time))
        return RPCResult(True)

    @rpc
    def get_log_head(self, context: Context) -> RPCResult[int]:
        return RPCResult((HEAD.get(context) or LogHead()).next_sequence - 1)

    @rpc
    def get_log_page(self, context: Context, input: PageRequest) -> RPCResult[Page]:
        end = input.end
        head = (HEAD.get(context) or LogHead()).next_sequence - 1
        if end < 0 or end > head:
            raise ValueError('invalid page token')
        if end == 0:
            return RPCResult(Page(0, [], 0))
        start = max(1, end - PAGE_SIZE + 1)
        entries: list[LogEntry] = []
        for key in dict.fromkeys((chunk_key(start), chunk_key(end), 'current')):
            chunk = CHUNKS.get(context, key)
            if chunk:
                entries.extend(entry for entry in chunk.entries if start <= entry.sequence <= end)
        entries.sort(key=lambda entry: entry.sequence, reverse=True)
        if len(entries) != end - start + 1:
            raise ValueError('page is unavailable')
        return RPCResult(Page(end, entries, start - 1))

    @rpc
    def close_gym(self, context: Context) -> None:
        CLOSE.publish(context, True)

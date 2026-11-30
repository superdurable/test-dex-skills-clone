"""Climbing-gym member directory and check-in log, as Dex Flows.

GymFlow (one run per gym, Flow ID "gym-<gym_id>")
  * members: AttributeMap, one instance per normalized card number, so a lookup or
    update loads and locks only that member.
  * check-ins: RPC publishes to a Channel (no lock, never lost, never refused for
    contention); one applier Step numbers them and appends them to log segments.
LogSegmentFlow (one run per 100,000 check-ins, Flow ID "gym-<gym_id>-log-<k>")
  * chunks: AttributeMap, 100 entries per chunk (immutable once full), so a page
    read loads at most two chunks and a gym's log never hits one run's state limit.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from dex import (
    AsyncClient, AsyncContext, Attribute, AttributeMap, Channel, Context, Flow,
    PersistenceSchema, RPCInvokeOptions, RPCResult, StartFlowOptions, Step,
    StepDecision, StepList, StepOptions, Wait, go_to, rpc,
)

CHUNK_SIZE = 100          # entries per chunk == page size
SEGMENT_CHUNKS = 1000     # chunks per log segment flow
SEGMENT_ENTRIES = CHUNK_SIZE * SEGMENT_CHUNKS
APPLY_BATCH = 100

TIERS = ("day-pass", "standard", "premium")


def normalize_card(card: str) -> str:
    """' abc-12345' and 'ABC-12345' are the same member."""
    key = re.sub(r"\s+", "", card or "").upper()
    if not key or "/" in key:
        raise ValueError(f"invalid card number: {card!r}")
    return key


def gym_flow_id(gym_id: str) -> str:
    return f"gym-{gym_id}"


def segment_flow_id(gym_id: str, k: int) -> str:
    return f"gym-{gym_id}-log-{k}"


def chunk_key(chunk: int) -> str:
    return f"{chunk:010d}"


@dataclass(frozen=True)
class Member:
    name: str
    tier: str
    waiver_signed_on: str | None  # ISO date
    belay_certified: bool


@dataclass(frozen=True)
class RegisterMember:
    card: str
    name: str
    tier: str = "standard"
    waiver_signed_on: str | None = None
    belay_certified: bool = False


@dataclass(frozen=True)
class UpdateMember:
    """None means 'leave unchanged'."""
    card: str
    name: str | None = None
    tier: str | None = None
    waiver_signed_on: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class MemberResult:
    status: str  # "ok" | "exists" | "not_found" | "invalid"
    card: str = ""
    member: Member | None = None
    detail: str = ""


@dataclass(frozen=True)
class CheckIn:
    card: str
    at: str  # ISO timestamp


@dataclass(frozen=True)
class Entry:
    seq: int
    card: str
    at: str


@dataclass(frozen=True)
class LogChunk:
    entries: list[Entry] = field(default_factory=list)


@dataclass(frozen=True)
class GymConfig:
    gym_id: str


@dataclass(frozen=True)
class SegmentConfig:
    gym_id: str
    index: int


@dataclass(frozen=True)
class SegmentAppend:
    base_seq: int
    entries: list[Entry]


MEMBERS = AttributeMap("members", Member)
CHECKINS = Channel("checkins", CheckIn)
NEXT_SEQ = Attribute("next-seq", int)       # committed check-ins of the gym

LOG_CHUNKS = AttributeMap("log-chunks", LogChunk)
SEGMENT_COUNT = Attribute("segment-count", int)


class ApplyCheckIns(Step[None]):
    """Single applier: numbers check-ins in publish order and appends them to the log."""

    def __init__(self, client: AsyncClient, segment_flow: "LogSegmentFlow") -> None:
        self._client = client
        self._segment_flow = segment_flow

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CHECKINS.for_range(at_least=1, at_most=APPLY_BATCH))

    def get_step_options(self) -> StepOptions:
        return StepOptions()

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        gym_id = context.flow_id.removeprefix("gym-")
        base = NEXT_SEQ.get(context)
        entries = [Entry(base + i, m.card, m.at) for i, m in enumerate(CHECKINS.results(context))]
        by_segment: dict[int, list[Entry]] = {}
        for e in entries:
            by_segment.setdefault(e.seq // SEGMENT_ENTRIES, []).append(e)
        for k, seg_entries in sorted(by_segment.items()):
            seg_id = segment_flow_id(gym_id, k)
            # Idempotent start: the same request id attaches to the existing run.
            await self._client.start_flow(
                self._segment_flow, seg_id, None,
                StartFlowOptions(request_id=f"open-{seg_id}", ignore_already_started=True),
            )
            chunks = sorted({e.seq // CHUNK_SIZE for e in seg_entries})
            await self._client.invoke_rpc(
                self._segment_flow.append_entries, seg_id,
                SegmentAppend(seg_entries[0].seq, seg_entries),
                options=RPCInvokeOptions(
                    load_attribute_map_instances=tuple(LOG_CHUNKS.load(chunk_key(c)) for c in chunks),
                    request_id=f"append-{seg_id}-{seg_entries[0].seq}",
                ),
            )
        NEXT_SEQ.set(context, base + len(entries))
        return go_to(self, None)


class LogSegmentFlow(Flow[None]):
    """Holds up to SEGMENT_ENTRIES log entries. Only exposes an append RPC; pages
    are read straight from its chunk instances by the Client."""

    def get_steps(self) -> StepList[None]:
        return StepList.without_start_step()

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOG_CHUNKS, SEGMENT_COUNT)

    @rpc(lock_attributes=(SEGMENT_COUNT.lock(),))
    def append_entries(self, context: Context, input: SegmentAppend) -> RPCResult[int]:
        have = SEGMENT_COUNT.get(context)
        seg_start = (input.base_seq // SEGMENT_ENTRIES) * SEGMENT_ENTRIES
        expected = seg_start + have
        if input.base_seq > expected:
            raise ValueError(f"gap in log: expected {expected}, got {input.base_seq}")
        fresh = [e for e in input.entries if e.seq >= expected]  # repeats are skipped
        by_chunk: dict[int, list[Entry]] = {}
        for e in fresh:
            by_chunk.setdefault(e.seq // CHUNK_SIZE, []).append(e)
        for c, es in by_chunk.items():
            old = LOG_CHUNKS.get(context, chunk_key(c))
            LOG_CHUNKS.set(context, chunk_key(c), LogChunk((old.entries if old else []) + es))
        SEGMENT_COUNT.set(context, have + len(fresh))
        return RPCResult(have + len(fresh))


class GymFlow(Flow[GymConfig]):
    def __init__(self, client: AsyncClient, segment_flow: LogSegmentFlow) -> None:
        self.apply = ApplyCheckIns(client, segment_flow)

    def get_steps(self) -> StepList[GymConfig]:
        return StepList.start_step(_Open(self.apply)).other_steps(self.apply)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, CHECKINS, NEXT_SEQ)

    # Callers pass lock + load of exactly the member's instance via RPCInvokeOptions.
    @rpc
    def register_member(self, context: Context, input: RegisterMember) -> RPCResult[MemberResult]:
        try:
            key = normalize_card(input.card)
        except ValueError as e:
            return RPCResult(MemberResult("invalid", detail=str(e)))
        if input.tier not in TIERS:
            return RPCResult(MemberResult("invalid", key, detail=f"unknown tier {input.tier!r}"))
        if MEMBERS.get(context, key) is not None:
            return RPCResult(MemberResult("exists", key, MEMBERS.get(context, key)))
        m = Member(input.name, input.tier, input.waiver_signed_on, input.belay_certified)
        MEMBERS.set(context, key, m)
        return RPCResult(MemberResult("ok", key, m))

    @rpc
    def update_member(self, context: Context, input: UpdateMember) -> RPCResult[MemberResult]:
        try:
            key = normalize_card(input.card)
        except ValueError as e:
            return RPCResult(MemberResult("invalid", detail=str(e)))
        cur = MEMBERS.get(context, key)
        if cur is None:
            return RPCResult(MemberResult("not_found", key))
        if input.tier is not None and input.tier not in TIERS:
            return RPCResult(MemberResult("invalid", key, detail=f"unknown tier {input.tier!r}"))
        new = Member(
            cur.name if input.name is None else input.name,
            cur.tier if input.tier is None else input.tier,
            cur.waiver_signed_on if input.waiver_signed_on is None else input.waiver_signed_on,
            cur.belay_certified if input.belay_certified is None else input.belay_certified,
        )
        MEMBERS.set(context, key, new)
        return RPCResult(MemberResult("ok", key, new))

    @rpc
    def record_check_in(self, context: Context, input: CheckIn) -> RPCResult[str]:
        key = normalize_card(input.card)
        CHECKINS.publish(context, CheckIn(key, input.at))
        return RPCResult("accepted")


class _Open(Step[GymConfig]):
    """Start step: hand over to the long-running applier."""

    def __init__(self, apply: ApplyCheckIns) -> None:
        self._apply = apply

    def execute(self, context: Context, input: GymConfig) -> StepDecision:
        return go_to(self._apply, None)

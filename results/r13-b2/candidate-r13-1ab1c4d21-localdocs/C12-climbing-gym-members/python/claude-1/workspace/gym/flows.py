"""Dex Flows of the climbing-gym application.

GymFlow (one run per gym)      : the member directory, one AttributeMap instance per member.
GymLogSegmentFlow (per gym, n) : a bounded slice of the gym's check-in log.  A gym collects
                                 millions of check-ins, far over one run's 64 MiB state budget,
                                 so the log is split into fixed-size segments, each its own
                                 run owned by the gym (opened and closed with it).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import quote

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, Wait, graceful_complete, rpc,
)

SEGMENT_SIZE = 100_000   # entries per log segment run
PAGE_SIZE = 100          # entries per page; SEGMENT_SIZE is a multiple so chunks never straddle runs
assert SEGMENT_SIZE % PAGE_SIZE == 0

_GYM_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def normalize_card(card: str) -> str:
    """' abc-12345' and 'ABC-12345' are the same member: drop whitespace, upper-case."""
    out = "".join(card.split()).upper()
    if not out:
        raise ValueError("empty card number")
    return out


def member_key(card: str) -> str:
    """AttributeMap instance key (no '/' allowed) of a card number."""
    return quote(normalize_card(card), safe="")


def gym_flow_id(gym: str) -> str:
    if not _GYM_ID.match(gym):
        raise ValueError("gym id must match [A-Za-z0-9_-]{1,64}")
    return f"gym-{gym}"


def segment_flow_id(gym: str, n: int) -> str:
    return f"gymlog-{gym_flow_id(gym)[4:]}-{n:06d}"


def chunk_key(local_index: int) -> str:
    return f"{local_index:08d}"


# ---------------------------------------------------------------- payloads

@dataclass(frozen=True)
class Member:
    card: str                      # normalized
    name: str
    tier: str
    waiver_signed: str             # ISO date, e.g. 2025-03-01
    belay_certified: bool = False


@dataclass(frozen=True)
class MemberUpdate:
    card: str
    name: str | None = None
    tier: str | None = None
    waiver_signed: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class MemberResult:
    status: str                    # ok | exists | not_found
    member: Member | None = None


@dataclass(frozen=True)
class CheckIn:
    card: str
    at: str                        # ISO-8601 UTC


@dataclass(frozen=True)
class Chunk:
    entries: list[CheckIn] = field(default_factory=list)


@dataclass(frozen=True)
class AppendRequest:
    expected_count: int
    entry: CheckIn


@dataclass(frozen=True)
class AppendResult:
    status: str                    # ok | stale | full


# ---------------------------------------------------------------- gym flow

MEMBERS = AttributeMap("members", Member)
LOG_SEGMENT = Attribute("log-segment", int)      # hint: newest log segment number
_NEVER = Channel("gym-never-published", type(None))


class GymOpen(Step[None]):
    """The gym's lifetime: waits until the gym is closed (stop_flow). Never completes by itself."""

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(_NEVER.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("closed")


class GymFlow(Flow[None]):
    def __init__(self) -> None:
        self.open = GymOpen()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.open)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, LOG_SEGMENT, _NEVER)

    # Callers pass RPCInvokeOptions locking and loading exactly MEMBERS[member_key(card)].
    @rpc
    def register_member(self, context: Context, member: Member) -> RPCResult[MemberResult]:
        key = member_key(member.card)
        existing = MEMBERS.get(context, key)
        if existing is not None:
            return RPCResult(MemberResult("exists", existing))
        stored = Member(normalize_card(member.card), member.name, member.tier,
                        member.waiver_signed, member.belay_certified)
        MEMBERS.set(context, key, stored)
        return RPCResult(MemberResult("ok", stored))

    @rpc
    def update_member(self, context: Context, update: MemberUpdate) -> RPCResult[MemberResult]:
        key = member_key(update.card)
        cur = MEMBERS.get(context, key)
        if cur is None:
            return RPCResult(MemberResult("not_found"))
        new = Member(
            cur.card,
            cur.name if update.name is None else update.name,
            cur.tier if update.tier is None else update.tier,
            cur.waiver_signed if update.waiver_signed is None else update.waiver_signed,
            cur.belay_certified if update.belay_certified is None else update.belay_certified,
        )
        MEMBERS.set(context, key, new)
        return RPCResult(MemberResult("ok", new))

    @rpc(lock_attributes=(LOG_SEGMENT.lock(),))
    def advance_log_segment(self, context: Context, segment: int) -> RPCResult[int]:
        cur = LOG_SEGMENT.get(context)
        if segment > cur:
            LOG_SEGMENT.set(context, segment)
            cur = segment
        return RPCResult(cur)


# ------------------------------------------------------------ log segment

COUNT = Attribute("count", int)
CHUNKS = AttributeMap("chunks", Chunk)


class SegmentOpen(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(_NEVER.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("closed")


class GymLogSegmentFlow(Flow[None]):
    def __init__(self) -> None:
        self.open = SegmentOpen()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.open)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(COUNT, CHUNKS, _NEVER)

    # Serialized by the COUNT lock; callers also lock and load the chunk instance that
    # expected_count falls in.  A stale expected_count is answered, never applied.
    @rpc(lock_attributes=(COUNT.lock(),))
    def append_check_in(self, context: Context, req: AppendRequest) -> RPCResult[AppendResult]:
        n = COUNT.get(context)
        if n != req.expected_count:
            return RPCResult(AppendResult("stale"))
        if n >= SEGMENT_SIZE:
            return RPCResult(AppendResult("full"))
        key = chunk_key(n // PAGE_SIZE)
        chunk = CHUNKS.get(context, key)
        entries = list(chunk.entries) if chunk is not None else []
        entries.append(req.entry)
        CHUNKS.set(context, key, Chunk(entries))
        COUNT.set(context, n + 1)
        return RPCResult(AppendResult("ok"))


GYM_FLOW = GymFlow()
LOG_SEGMENT_FLOW = GymLogSegmentFlow()
ALL_FLOWS = [GYM_FLOW, LOG_SEGMENT_FLOW]

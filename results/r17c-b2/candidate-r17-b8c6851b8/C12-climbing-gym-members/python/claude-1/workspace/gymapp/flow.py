"""GymFlow: one long-lived Flow per gym (Flow ID = gym id).

State layout (all inside the gym's run, so closing the Flow closes everything):
  members      AttributeMap keyed by normalized card number: one instance per member,
               so lookups/updates load and lock exactly one member.
  log-current  AttributeMap, single instance "current": the mutable tail chunk (<100).
  log-chunk    AttributeMap: immutable archived chunks of exactly 100 check-ins,
               keyed by zero-padded chunk index.
  log-next-seq Attribute: number of check-ins so far (next sequence number).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCInvokeOptions,
    RPCResult, Step, StepDecision, StepList, Wait, force_complete, rpc,
)

PAGE_SIZE = 100
CHUNK_SIZE = 100
CURRENT_KEY = "current"
TIERS = ("basic", "standard", "premium")


def normalize_card(raw: str) -> str:
    """' abc-12345' and 'ABC-12345' are the same member: strip all whitespace, upper-case."""
    key = re.sub(r"\s+", "", raw or "").upper()
    if not key or "/" in key:
        raise ValueError("invalid card number")
    return key


def chunk_key(index: int) -> str:
    return f"{index:012d}"


@dataclass(frozen=True)
class Member:
    card: str
    name: str
    tier: str
    waiver_signed: str | None = None  # ISO date, YYYY-MM-DD
    belay_certified: bool = False


@dataclass(frozen=True)
class RegisterMember:
    card: str
    name: str
    tier: str = "basic"
    waiver_signed: str | None = None
    belay_certified: bool = False


@dataclass(frozen=True)
class UpdateMember:
    """Only the fields that are set change."""
    card: str
    name: str | None = None
    tier: str | None = None
    waiver_signed: str | None = None
    belay_certified: bool | None = None


@dataclass(frozen=True)
class MemberResult:
    status: str  # "ok" | "exists" | "not_found" | "invalid"
    member: Member | None = None
    detail: str = ""


@dataclass(frozen=True)
class CheckIn:
    seq: int
    card: str
    time: str  # ISO-8601 UTC


@dataclass(frozen=True)
class Chunk:
    entries: list[CheckIn] = field(default_factory=list)


@dataclass(frozen=True)
class CheckInRequest:
    card: str


@dataclass(frozen=True)
class GymInfo:
    name: str


MEMBERS = AttributeMap("members", Member)
LOG_CURRENT = AttributeMap("log-current", Chunk)
LOG_CHUNKS = AttributeMap("log-chunk", Chunk)
NEXT_SEQ = Attribute("log-next-seq", int)
CLOSE_REQUESTS = Channel("close-requests", type(None))


def _validate(tier: str | None, waiver: str | None) -> str:
    if tier is not None and tier not in TIERS:
        return f"tier must be one of {TIERS}"
    if waiver:
        try:
            datetime.strptime(waiver, "%Y-%m-%d")
        except ValueError:
            return "waiver_signed must be YYYY-MM-DD"
    return ""


class GymOpen(Step[GymInfo]):
    """The gym is open until a close request arrives; then the whole Flow closes."""

    def wait_for(self, context: Context, input: GymInfo) -> Wait:
        return Wait.until(CLOSE_REQUESTS.for_one())

    def execute(self, context: Context, input: GymInfo) -> StepDecision:
        return force_complete(input.name)


class GymFlow(Flow[GymInfo]):
    def __init__(self) -> None:
        self.gym_open = GymOpen()

    def get_steps(self) -> StepList[GymInfo]:
        return StepList.start_step(self.gym_open)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(MEMBERS, LOG_CURRENT, LOG_CHUNKS, NEXT_SEQ, CLOSE_REQUESTS)

    # Member writes: transactional, lock + load only this member's instance.
    # Different members never contend; the same member serializes (caller may get a
    # lock conflict and retry).
    @rpc(timeout=timedelta(seconds=10))
    def register_member(self, context: Context, req: RegisterMember) -> RPCResult[MemberResult]:
        try:
            key = normalize_card(req.card)
        except ValueError as e:
            return RPCResult(MemberResult("invalid", detail=str(e)))
        problem = _validate(req.tier, req.waiver_signed)
        if problem or not req.name.strip():
            return RPCResult(MemberResult("invalid", detail=problem or "name required"))
        if MEMBERS.get(context, key) is not None:
            return RPCResult(MemberResult("exists", MEMBERS.get(context, key)))
        m = Member(key, req.name.strip(), req.tier, req.waiver_signed, req.belay_certified)
        MEMBERS.set(context, key, m)
        return RPCResult(MemberResult("ok", m))

    @rpc(timeout=timedelta(seconds=10))
    def update_member(self, context: Context, req: UpdateMember) -> RPCResult[MemberResult]:
        try:
            key = normalize_card(req.card)
        except ValueError as e:
            return RPCResult(MemberResult("invalid", detail=str(e)))
        problem = _validate(req.tier, req.waiver_signed)
        if problem or (req.name is not None and not req.name.strip()):
            return RPCResult(MemberResult("invalid", detail=problem or "name required"))
        cur = MEMBERS.get(context, key)
        if cur is None:
            return RPCResult(MemberResult("not_found"))
        new = replace(
            cur,
            name=req.name.strip() if req.name is not None else cur.name,
            tier=req.tier if req.tier is not None else cur.tier,
            waiver_signed=req.waiver_signed if req.waiver_signed is not None else cur.waiver_signed,
            belay_certified=(req.belay_certified if req.belay_certified is not None
                             else cur.belay_certified),
        )
        MEMBERS.set(context, key, new)
        return RPCResult(MemberResult("ok", new))

    # Check-in append: one short critical section on the sequence counter + tail chunk.
    @rpc(
        timeout=timedelta(seconds=10),
        lock_attributes=(NEXT_SEQ.lock(), LOG_CURRENT.lock(CURRENT_KEY)),
        load_attribute_map_instances=(LOG_CURRENT.load(CURRENT_KEY),),
    )
    def check_in(self, context: Context, req: CheckInRequest) -> RPCResult[CheckIn]:
        card = normalize_card(req.card)
        seq = NEXT_SEQ.get(context)
        tail = LOG_CURRENT.get(context, CURRENT_KEY) or Chunk()
        entry = CheckIn(seq, card, datetime.now(timezone.utc).isoformat())
        entries = [*tail.entries, entry]
        if len(entries) >= CHUNK_SIZE:
            LOG_CHUNKS.set(context, chunk_key(seq // CHUNK_SIZE), Chunk(entries))
            LOG_CURRENT.set(context, CURRENT_KEY, Chunk([]))
        else:
            LOG_CURRENT.set(context, CURRENT_KEY, Chunk(entries))
        NEXT_SEQ.set(context, seq + 1)
        return RPCResult(entry)

    @rpc(timeout=timedelta(seconds=10))
    def close_gym(self, context: Context) -> None:
        CLOSE_REQUESTS.publish(context, None)


def member_options(card: str, request_id: str) -> RPCInvokeOptions:
    key = normalize_card(card)
    return RPCInvokeOptions(
        lock_attribute_map_instances=(MEMBERS.lock(key),),
        load_attribute_map_instances=(MEMBERS.load(key),),
        request_id=request_id,
    )

"""Application API over the Dex Client: every user action of the gym desks."""
from __future__ import annotations

import asyncio
import random
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions, StopFlowOptions,
    FlowClosingError, FlowStatus,
)

from .flows import (
    AppendRequest, CHUNKS, COUNT, GYM_FLOW, LOG_SEGMENT, LOG_SEGMENT_FLOW, MEMBERS, PAGE_SIZE,
    SEGMENT_SIZE, CheckIn, Member, MemberUpdate, chunk_key, gym_flow_id, member_key,
    normalize_card, segment_flow_id,
)


class GymNotFound(Exception):
    pass


class MemberNotFound(Exception):
    pass


class MemberExists(Exception):
    pass


class Busy(Exception):
    """Another desk is changing the same record right now; try again."""


@dataclass(frozen=True)
class LogEntry:
    seq: int
    card: str
    at: str


@dataclass(frozen=True)
class LogPage:
    entries: list[LogEntry]        # newest first
    cursor: int                    # this page holds seqs [cursor-100, cursor): stable forever
    next_cursor: int | None        # cursor of the next (older) page; None at the beginning


_GONE = (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError)


class GymService:
    def __init__(self, client: AsyncClient, lock_retries: int = 8) -> None:
        self.client = client
        self.lock_retries = lock_retries

    # ----------------------------------------------------------- helpers
    async def _rpc(self, method, flow_id, arg, options: RPCInvokeOptions, *, gym: str,
                   retries: int | None = None):
        """Invoke an RPC; retry lock conflicts with jittered backoff (same request id)."""
        for attempt in range(retries or self.lock_retries):
            try:
                return await self.client.invoke_rpc(method, flow_id, arg, options=options)
            except RpcLockConflictError:
                await asyncio.sleep(random.uniform(0, min(0.25, 0.01 * 2 ** attempt)))
            except _GONE as e:
                raise GymNotFound(gym) from e
        raise Busy("record is busy, try again")

    def _member_options(self, card: str) -> RPCInvokeOptions:
        key = member_key(card)
        return RPCInvokeOptions(
            lock_attribute_map_instances=(MEMBERS.lock(key),),
            load_attribute_map_instances=(MEMBERS.load(key),),
            request_id=uuid.uuid4().hex,
        )

    async def _require_open(self, gym: str) -> None:
        """Reads still work on a retained closed run, so check the gym is open."""
        try:
            info = await self.client.describe_flow(gym_flow_id(gym))
        except FlowNotFoundError as e:
            raise GymNotFound(gym) from e
        if info.status is not FlowStatus.RUNNING:
            raise GymNotFound(gym)

    # ------------------------------------------------------- gym lifecycle
    async def open_gym(self, gym: str) -> bool:
        """Open directory and log of a joining gym. False when it is already open."""
        gid = gym_flow_id(gym)
        opts = StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING)
        try:
            await self.client.start_flow(GYM_FLOW, gid, None, opts)
        except FlowAlreadyStartedError:
            return False
        run_id = (await self.client.describe_flow(gid)).run_id
        await self._start_segment(gym, 0, run_id)
        return True

    async def _start_segment(self, gym: str, n: int, gym_run_id: str) -> None:
        opts = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            ignore_already_started=True,
            request_id=f"segment-{gym_run_id}-{n}",
        )
        try:
            await self.client.start_flow(LOG_SEGMENT_FLOW, segment_flow_id(gym, n), None, opts)
        except FlowAlreadyStartedError:
            pass

    async def close_gym(self, gym: str) -> int:
        """Close the whole gym: every log segment, then the directory. Returns segments closed.
        Safe to repeat after a partial failure."""
        gid = gym_flow_id(gym)
        closed = 0
        n = 0
        while True:
            try:
                await self.client.describe_flow(segment_flow_id(gym, n))
            except FlowNotFoundError:
                break
            try:
                await self.client.stop_flow(segment_flow_id(gym, n), StopFlowOptions())
                closed += 1
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                pass
            n += 1
        try:
            await self.client.stop_flow(gid, StopFlowOptions())
        except _GONE as e:
            if closed == 0:
                raise GymNotFound(gym) from e
        return closed

    # ------------------------------------------------------------ members
    async def register_member(self, gym: str, card: str, name: str, tier: str,
                              waiver_signed: str, belay_certified: bool = False) -> Member:
        m = Member(normalize_card(card), name, tier, waiver_signed, belay_certified)
        res = await self._rpc(GYM_FLOW.register_member, gym_flow_id(gym), m,
                              self._member_options(card), gym=gym)
        if res.status == "exists":
            raise MemberExists(m.card)
        return res.member

    async def update_member(self, gym: str, card: str, *, name: str | None = None,
                            tier: str | None = None, waiver_signed: str | None = None,
                            belay_certified: bool | None = None) -> Member:
        u = MemberUpdate(normalize_card(card), name, tier, waiver_signed, belay_certified)
        res = await self._rpc(GYM_FLOW.update_member, gym_flow_id(gym), u,
                              self._member_options(card), gym=gym)
        if res.status == "not_found":
            raise MemberNotFound(u.card)
        return res.member

    async def get_member(self, gym: str, card: str) -> Member | None:
        """Loads just this member's record (no Worker, no other members)."""
        await self._require_open(gym)
        try:
            values = await self.client.get_attributes(
                gym_flow_id(gym), MEMBERS.instance(member_key(card)))
        except FlowNotFoundError as e:
            raise GymNotFound(gym) from e
        return values.get(MEMBERS.instance(member_key(card)))

    # ----------------------------------------------------------- check-ins
    async def _segment_count(self, gym: str, n: int) -> int | None:
        try:
            v = await self.client.get_attributes(segment_flow_id(gym, n), COUNT)
        except FlowNotFoundError:
            return None
        return v.get(COUNT, 0)

    async def _head_segment(self, gym: str) -> int:
        try:
            v = await self.client.get_attributes(gym_flow_id(gym), LOG_SEGMENT)
        except FlowNotFoundError as e:
            raise GymNotFound(gym) from e
        return v.get(LOG_SEGMENT, 0)

    async def check_in(self, gym: str, card: str, at: str | None = None) -> int:
        """Append to the gym's log; returns the entry's sequence number. A stable request id
        makes a retry after an unknown outcome apply at most once."""
        entry = CheckIn(normalize_card(card), at or datetime.now(timezone.utc).isoformat())
        request_id = uuid.uuid4().hex
        seg = await self._head_segment(gym)
        for _ in range(10_000):
            count = await self._segment_count(gym, seg)
            if count is None:
                gid = gym_flow_id(gym)
                try:
                    run_id = (await self.client.describe_flow(gid)).run_id
                except FlowNotFoundError as e:
                    raise GymNotFound(gym) from e
                await self._start_segment(gym, seg, run_id)
                continue
            if count >= SEGMENT_SIZE:
                seg += 1
                continue
            opts = RPCInvokeOptions(
                lock_attribute_map_instances=(CHUNKS.lock(chunk_key(count // PAGE_SIZE)),),
                load_attribute_map_instances=(CHUNKS.load(chunk_key(count // PAGE_SIZE)),),
                request_id=f"{request_id}-{seg}-{count}",
            )
            res = await self._rpc(LOG_SEGMENT_FLOW.append_check_in, segment_flow_id(gym, seg),
                                  AppendRequest(count, entry), opts, gym=gym, retries=200)
            if res.status == "ok":
                if seg > 0:
                    await self._advance_hint(gym, seg)
                return seg * SEGMENT_SIZE + count
            # stale / full: re-read and go again
        raise Busy("check-in log is busy, try again")

    async def _advance_hint(self, gym: str, seg: int) -> None:
        if seg <= await self._head_segment(gym):
            return
        try:
            await self._rpc(GYM_FLOW.advance_log_segment, gym_flow_id(gym), seg,
                            RPCInvokeOptions(request_id=uuid.uuid4().hex), gym=gym)
        except Busy:
            pass  # only a hint; a later check-in advances it

    async def log_size(self, gym: str) -> int:
        seg = await self._head_segment(gym)
        while True:
            count = await self._segment_count(gym, seg)
            if count is None:
                return seg * SEGMENT_SIZE
            if count < SEGMENT_SIZE:
                return seg * SEGMENT_SIZE + count
            seg += 1

    async def log_page(self, gym: str, cursor: int | None = None) -> LogPage:
        """Newest-first page of 100. cursor=None means the newest page; pass next_cursor for
        older ones. A page is defined by its cursor, so re-reading it shows the same entries."""
        await self._require_open(gym)
        if cursor is None:
            cursor = await self.log_size(gym)
        if cursor < 0:
            raise ValueError("bad cursor")
        lo = max(0, cursor - PAGE_SIZE)
        found: dict[int, CheckIn] = {}
        chunks = range(lo // PAGE_SIZE, (cursor - 1) // PAGE_SIZE + 1) if cursor > lo else range(0)
        by_seg: dict[int, list[int]] = {}
        for c in chunks:
            by_seg.setdefault(c * PAGE_SIZE // SEGMENT_SIZE, []).append(c)
        for seg, cs in by_seg.items():
            refs = [CHUNKS.instance(chunk_key(c * PAGE_SIZE % SEGMENT_SIZE // PAGE_SIZE)) for c in cs]
            try:
                values = await self.client.get_attributes(segment_flow_id(gym, seg), *refs)
            except FlowNotFoundError as e:
                raise GymNotFound(gym) from e
            for c, ref in zip(cs, refs):
                chunk = values.get(ref)
                for i, e in enumerate(chunk.entries if chunk else []):
                    found[c * PAGE_SIZE + i] = e
        entries = [LogEntry(s, found[s].card, found[s].at)
                   for s in sorted(found, reverse=True) if lo <= s < cursor]
        return LogPage(entries, cursor, lo if lo > 0 else None)

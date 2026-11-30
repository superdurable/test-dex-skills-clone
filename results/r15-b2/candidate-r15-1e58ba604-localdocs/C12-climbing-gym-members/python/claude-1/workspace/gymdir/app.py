"""Application: Worker + Client wiring and the API the controller uses."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowClosingError, PullWorkerOptions, Registry, RPCInvokeOptions,
    RpcLockConflictError, StartFlowOptions, StopFlowOptions, WorkerOptions, open_blob_cache,
)

from .flows import (
    CHUNK_SIZE, LOG_CHUNKS, MEMBERS, NEXT_SEQ, SEGMENT_CHUNKS, SEGMENT_ENTRIES, CheckIn, Entry,
    GymConfig, GymFlow, LogSegmentFlow, Member, MemberResult, RegisterMember, UpdateMember,
    chunk_key, gym_flow_id, normalize_card, segment_flow_id,
)


class Busy(Exception):
    """Another desk is changing the same member right now; try again."""


@dataclass(frozen=True)
class LogPage:
    entries: list[Entry]        # newest first
    cursor: int                 # this page holds entries with seq < cursor (stable)
    next_cursor: int | None     # pass to read the next older page; None at the start


class GymDirectoryApp:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self._addr = server_address
        self._cache_dir = cache_dir
        self.segment_flow = LogSegmentFlow()
        self._client: AsyncClient | None = None
        self.gym_flow: GymFlow | None = None

    async def start(self) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 30))
        # The Client is needed by the applier Step, so build registry in two steps.
        holder = {}
        # Registry needs the flows; the flows need the client; the client needs the registry.
        # Break the cycle with a late-bound client proxy.
        proxy = _LateClient(holder)
        self.gym_flow = GymFlow(proxy, self.segment_flow)  # type: ignore[arg-type]
        self._registry = Registry([self.gym_flow, self.segment_flow], allow_async_handlers=True)
        self._client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=self._addr))
        holder["client"] = self._client
        self._worker = AsyncWorker(
            self._registry, self._cache,
            WorkerOptions(server_address=self._addr, pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self._worker.close()
        await self._worker_task
        await self._client.close()
        self._cache.close()

    # ---- gym lifecycle -------------------------------------------------
    async def open_gym(self, gym_id: str) -> None:
        await self._client.start_flow(
            self.gym_flow, gym_flow_id(gym_id), GymConfig(gym_id),
            StartFlowOptions(request_id=f"open-{gym_id}", ignore_already_started=True),
        )

    async def close_gym(self, gym_id: str) -> None:
        """Closes the directory and the whole log of the gym."""
        fid = gym_flow_id(gym_id)
        try:
            seq = await self.checkin_count(gym_id)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            seq = 0
        await self._stop(fid)
        for k in range(seq // SEGMENT_ENTRIES + 2):  # +1 for a segment started before commit
            await self._stop(segment_flow_id(gym_id, k))

    async def _stop(self, flow_id: str) -> None:
        try:
            await self._client.stop_flow(flow_id, StopFlowOptions())
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
            pass

    # ---- members ---------------------------------------------------------
    async def _member_rpc(self, gym_id: str, method, payload, card: str) -> MemberResult:
        key = normalize_card(card)
        opts = RPCInvokeOptions(
            lock_attribute_map_instances=(MEMBERS.lock(key),),
            load_attribute_map_instances=(MEMBERS.load(key),),
        )
        delay = 0.02
        for _ in range(8):
            try:
                return await self._client.invoke_rpc(
                    method, gym_flow_id(gym_id), payload, options=opts)
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 0.5)
        raise Busy(key)

    async def register_member(self, gym_id: str, m: RegisterMember) -> MemberResult:
        return await self._member_rpc(gym_id, self.gym_flow.register_member, m, m.card)

    async def update_member(self, gym_id: str, u: UpdateMember) -> MemberResult:
        return await self._member_rpc(gym_id, self.gym_flow.update_member, u, u.card)

    async def get_member(self, gym_id: str, card: str) -> tuple[str, Member] | None:
        key = normalize_card(card)
        values = await self._client.get_attributes(gym_flow_id(gym_id), MEMBERS.instance(key))
        m = values.get(MEMBERS.instance(key))
        return (key, m) if m is not None else None

    # ---- check-ins -------------------------------------------------------
    async def check_in(self, gym_id: str, card: str, at: str) -> None:
        """Raises on a full intake channel (RESOURCE_EXHAUSTED): caller retries later."""
        await self._client.invoke_rpc(
            self.gym_flow.record_check_in, gym_flow_id(gym_id), CheckIn(card, at))

    async def checkin_count(self, gym_id: str) -> int:
        v = await self._client.get_attributes(gym_flow_id(gym_id), NEXT_SEQ)
        return v.get(NEXT_SEQ, 0)

    async def log_page(self, gym_id: str, cursor: int | None = None) -> LogPage:
        total = await self.checkin_count(gym_id)
        before = total if cursor is None else min(cursor, total)
        lo = max(0, before - CHUNK_SIZE)
        if before <= 0:
            return LogPage([], 0, None)
        by_seg: dict[int, list[int]] = {}
        for c in range(lo // CHUNK_SIZE, (before - 1) // CHUNK_SIZE + 1):
            by_seg.setdefault(c // SEGMENT_CHUNKS, []).append(c)
        found: list[Entry] = []
        for k, chunks in by_seg.items():
            reads = [LOG_CHUNKS.instance(chunk_key(c)) for c in chunks]
            vals = await self._client.get_attributes(segment_flow_id(gym_id, k), *reads)
            for r in reads:
                chunk = vals.get(r)
                if chunk:
                    found.extend(e for e in chunk.entries if lo <= e.seq < before)
        found.sort(key=lambda e: e.seq, reverse=True)
        return LogPage(found, before, lo if lo > 0 else None)


class _LateClient:
    """Forwards to the real AsyncClient once it exists (Flow objects are built first)."""

    def __init__(self, holder: dict) -> None:
        self._h = holder

    def __getattr__(self, name):
        return getattr(self._h["client"], name)

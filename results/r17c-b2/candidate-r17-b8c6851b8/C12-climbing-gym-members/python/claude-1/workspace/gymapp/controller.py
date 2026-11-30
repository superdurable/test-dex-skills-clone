"""Minimal controller: starts the process (Worker + Client) and exposes every user action."""
from __future__ import annotations

import asyncio
import random
import tempfile
from dataclasses import dataclass
from uuid import uuid4

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, PullWorkerOptions, Registry, RPCInvokeOptions,
    RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import (
    CHUNK_SIZE, CURRENT_KEY, LOG_CHUNKS, LOG_CURRENT, MEMBERS, NEXT_SEQ, PAGE_SIZE,
    CheckIn, CheckInRequest, GymFlow, GymInfo, Member, MemberResult, RegisterMember,
    UpdateMember, chunk_key, member_options, normalize_card,
)

FLOW_PREFIX = "gym-"


@dataclass(frozen=True)
class LogPage:
    entries: list[CheckIn]       # newest first
    next_cursor: int | None      # pass back to get the next (older) page; None = end


class BusyError(Exception):
    """Lock contention persisted after retries; the caller may try again."""


class GymController:
    def __init__(self, server_address: str, cache_dir: str | None = None) -> None:
        self._addr = server_address
        self._cache_dir = cache_dir or tempfile.mkdtemp(prefix="gym-blob-")
        self.flow = GymFlow()
        self._worker_task: asyncio.Task[None] | None = None

    # ---- process lifecycle -------------------------------------------------
    async def start(self) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 28))
        self._registry = Registry([self.flow])
        self._worker = AsyncWorker(
            self._registry, self._cache,
            WorkerOptions(server_address=self._addr,
                          pull=PullWorkerOptions(max_concurrent_tasks=32)),
        )
        self._client = AsyncClient(self._registry, self._cache,
                                   ClientOptions(server_address=self._addr))
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self._worker.close()
        if self._worker_task:
            await self._worker_task
        await self._client.close()
        self._cache.close()

    # ---- gym membership of the chain ----------------------------------------
    @staticmethod
    def _fid(gym_id: str) -> str:
        return FLOW_PREFIX + gym_id.strip().lower()

    async def open_gym(self, gym_id: str, name: str = "") -> str:
        """Gym joins the chain: opens its directory and log. Idempotent per gym."""
        try:
            return await self._client.start_flow(
                self.flow, self._fid(gym_id), GymInfo(name or gym_id),
                StartFlowOptions(request_id=f"open-{self._fid(gym_id)}",
                                 ignore_already_started=True))
        except FlowAlreadyStartedError:
            raise ValueError(f"gym {gym_id} was already opened and closed or is open")

    async def close_gym(self, gym_id: str) -> None:
        """Gym leaves the chain: directory and log are closed as a whole."""
        try:
            await self._invoke(self.flow.close_gym, gym_id, None)
        except FlowNotActiveOrNotFoundError:
            pass
        await self._client.wait_for_flow(self._fid(gym_id), _secs(30))

    # ---- member actions ------------------------------------------------------
    async def register_member(self, gym_id: str, card: str, name: str, tier: str = "basic",
                              waiver_signed: str | None = None,
                              belay_certified: bool = False) -> MemberResult:
        key = _key(card)
        if key is None:
            return MemberResult("invalid", detail="invalid card number")
        return await self._invoke(
            self.flow.register_member, gym_id,
            RegisterMember(card, name, tier, waiver_signed, belay_certified), card)

    async def update_member(self, gym_id: str, card: str, *, name: str | None = None,
                           tier: str | None = None, waiver_signed: str | None = None,
                           belay_certified: bool | None = None) -> MemberResult:
        """Concurrent updates of one member serialize on its lock; after retries the
        caller gets BusyError and may try again. No change is ever lost."""
        if _key(card) is None:
            return MemberResult("invalid", detail="invalid card number")
        return await self._invoke(
            self.flow.update_member, gym_id,
            UpdateMember(card, name, tier, waiver_signed, belay_certified), card)

    async def get_member(self, gym_id: str, card: str) -> Member | None:
        """Reads exactly one member instance, straight from the Server."""
        key = _key(card)
        if key is None:
            return None
        vals = await self._client.get_attributes(self._fid(gym_id), MEMBERS.instance(key))
        return vals.get(MEMBERS.instance(key))

    # ---- check-ins -----------------------------------------------------------
    async def check_in(self, gym_id: str, card: str) -> CheckIn:
        if _key(card) is None:
            raise ValueError("invalid card number")
        return await self._invoke(self.flow.check_in, gym_id, CheckInRequest(card))

    async def get_log_page(self, gym_id: str, cursor: int | None = None) -> LogPage:
        """Newest first, 100 per page. cursor=None starts at the newest entry; the
        returned next_cursor selects entries strictly older than it, so the same cursor
        always returns the same entries (entries are immutable and sequence-numbered)."""
        fid = self._fid(gym_id)
        head = await self._client.get_attributes(
            fid, NEXT_SEQ, LOG_CURRENT.instance(CURRENT_KEY))
        next_seq = head.get(NEXT_SEQ, 0)
        before = next_seq if cursor is None else min(cursor, next_seq)
        lo = max(0, before - PAGE_SIZE)
        if before <= 0:
            return LogPage([], None)
        tail = head.get(LOG_CURRENT.instance(CURRENT_KEY))
        entries: dict[int, CheckIn] = {}
        if tail:
            entries.update({e.seq: e for e in tail.entries})
        need = [c for c in range(lo // CHUNK_SIZE, (before - 1) // CHUNK_SIZE + 1)
                if c < next_seq // CHUNK_SIZE]
        if need:
            reads = [LOG_CHUNKS.instance(chunk_key(c)) for c in need]
            vals = await self._client.get_attributes(fid, *reads)
            for r in reads:
                ch = vals.get(r)
                if ch:
                    entries.update({e.seq: e for e in ch.entries})
        page = [entries[s] for s in range(before - 1, lo - 1, -1) if s in entries]
        return LogPage(page, lo if lo > 0 else None)

    # ---- internals -----------------------------------------------------------
    async def _invoke(self, rpc_method, gym_id: str, arg, card: str | None = None):
        request_id = uuid4().hex  # stable across the retries of this one logical call
        if card is not None:
            options = member_options(card, request_id)
        else:
            options = RPCInvokeOptions(request_id=request_id)
        delay = 0.05
        for attempt in range(40):
            try:
                if arg is None:
                    return await self._client.invoke_rpc(
                        rpc_method, self._fid(gym_id), options=options)
                return await self._client.invoke_rpc(
                    rpc_method, self._fid(gym_id), arg, options=options)
            except RpcLockConflictError:
                if attempt == 39:
                    raise BusyError("busy, try again") from None
                await asyncio.sleep(delay * (0.5 + random.random()))
                delay = min(delay * 2, 0.5)


def _key(card: str) -> str | None:
    try:
        return normalize_card(card)
    except ValueError:
        return None


def _secs(n: int):
    from datetime import timedelta
    return timedelta(seconds=n)

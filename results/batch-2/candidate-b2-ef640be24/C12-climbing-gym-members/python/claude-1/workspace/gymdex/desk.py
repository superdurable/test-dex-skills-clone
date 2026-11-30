"""Application boundary: what a front desk / the controller calls."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

from dex import (
    AsyncClient, FlowAlreadyStartedError, IdReusePolicy, RPCInvokeOptions,
    RpcLockConflictError, StartFlowOptions,
)

from .gym_flow import (
    CURRENT, LOG_CHUNKS, LOG_STATE, MEMBERS, PAGE_SIZE, CheckInEntry,
    CheckInRequest, Departure, GymFlow, Member, MemberChange, MemberDraft,
    MemberOutcome, canonical_card, chunk_key, valid_card,
)

LOCK_RETRIES = 4


class MemberBusyError(Exception):
    """Another desk is changing this member right now; try again."""


class InvalidCardError(ValueError):
    pass


@dataclass(frozen=True)
class CheckInPage:
    entries: list[CheckInEntry]  # newest first
    older_page_token: int | None  # pass back to read the next older page


def gym_flow_id(gym_id: str) -> str:
    return f"gym-{gym_id.strip().lower()}"


def _card(raw: str) -> str:
    card = canonical_card(raw)
    if not valid_card(card):
        raise InvalidCardError(raw)
    return card


class GymDesk:
    def __init__(self, client: AsyncClient, flow: GymFlow) -> None:
        self.client = client
        self.flow = flow

    # -- gym lifecycle ---------------------------------------------------
    async def open_gym(self, gym_id: str) -> str:
        flow_id = gym_flow_id(gym_id)
        options = StartFlowOptions(
            request_id=f"open-{flow_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return await self.client.start_flow(self.flow, flow_id, None, options)
        except FlowAlreadyStartedError:
            raise  # the gym id is taken by a different run

    async def close_gym(self, gym_id: str) -> None:
        flow_id = gym_flow_id(gym_id)
        await self.client.invoke_rpc(self.flow.close_gym, flow_id, Departure())
        await self.client.wait_for_flow(flow_id, timeout=_seconds(30))

    # -- members ---------------------------------------------------------
    async def register_member(self, gym_id: str, card: str, name: str, tier: str,
                              waiver_signed_on: str, belay_certified: bool = False) -> MemberOutcome:
        key = _card(card)
        draft = MemberDraft(key, name, tier, waiver_signed_on, belay_certified)
        return await self._write(gym_id, key, self.flow.register_member, draft)

    async def update_member(self, gym_id: str, card: str, *, name: str | None = None,
                            tier: str | None = None, waiver_signed_on: str | None = None,
                            belay_certified: bool | None = None) -> MemberOutcome:
        key = _card(card)
        change = MemberChange(key, name, tier, waiver_signed_on, belay_certified)
        return await self._write(gym_id, key, self.flow.update_member, change)

    async def get_member(self, gym_id: str, card: str) -> Member | None:
        """Reads exactly one map instance; never loads the directory."""
        instance = MEMBERS.instance(_card(card))
        values = await self.client.get_attributes(gym_flow_id(gym_id), instance)
        return values.get(instance)

    async def _write(self, gym_id, key, method, payload) -> MemberOutcome:
        options = RPCInvokeOptions(
            lock_attribute_map_instances=(MEMBERS.lock(key),),
            load_attribute_map_instances=(MEMBERS.load(key),),
        )
        for attempt in range(LOCK_RETRIES):
            try:
                result = await self.client.invoke_rpc(
                    method, gym_flow_id(gym_id), payload, options=options)
                return result
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * (attempt + 1))
        raise MemberBusyError(key)

    # -- check-ins -------------------------------------------------------
    async def check_in(self, gym_id: str, card: str, checked_in_at: str) -> bool:
        """checked_in_at (ISO-8601) comes from the desk; the Flow reads no clock."""
        request = CheckInRequest(_card(card), checked_in_at)
        return await self.client.invoke_rpc(self.flow.record_check_in, gym_flow_id(gym_id), request)

    async def get_check_in_page(self, gym_id: str, page_token: int | None = None) -> CheckInPage:
        """Newest first, 100 per page. A token is a fixed sequence boundary, so
        the same token always returns the same entries; no token = newest page."""
        flow_id = gym_flow_id(gym_id)
        state_values = await self.client.get_attributes(flow_id, LOG_STATE)
        state = state_values.get(LOG_STATE)
        next_sequence = state.next_sequence if state else 0
        archived = state.archived_count if state else 0
        before = next_sequence if page_token is None else min(page_token, next_sequence)
        low = max(0, before - PAGE_SIZE)
        if before <= 0:
            return CheckInPage([], None)
        starts = {(low // PAGE_SIZE) * PAGE_SIZE, ((before - 1) // PAGE_SIZE) * PAGE_SIZE}
        reads = [LOG_CHUNKS.instance(chunk_key(s)) for s in sorted(starts)]
        if max(starts) >= archived:
            reads.append(LOG_CHUNKS.instance(CURRENT))  # may hold the newest block
        values = await self.client.get_attributes(flow_id, *reads)
        found: dict[int, CheckInEntry] = {}
        for read in reads:
            chunk = values.get(read)
            for entry in (chunk.entries if chunk else []):
                if low <= entry.sequence < before:
                    found[entry.sequence] = entry
        entries = sorted(found.values(), key=lambda e: e.sequence, reverse=True)
        return CheckInPage(entries, low if low > 0 else None)


def _seconds(n: int):
    from datetime import timedelta
    return timedelta(seconds=n)

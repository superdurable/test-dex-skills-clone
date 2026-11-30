"""Application boundary: Worker + Client wiring and typed gym operations."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, Registry,
    RPCInvokeOptions, RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .gym_flow import (
    CHUNKS, CURRENT, MEMBERS, PAGE_SIZE, CheckIn, CheckInChunk, CheckInRequest, GymFlow,
    GymOpening, Member, MemberResult, RegisterMember, UpdateMember, normalize_card, valid_token,
)

GYM_FLOW = GymFlow()


class TryAgain(Exception):
    """Another desk is changing the same member right now; retry."""


class UnknownGym(Exception):
    pass


@dataclass(frozen=True)
class LogPage:
    entries: list[CheckIn]  # newest first
    next_token: str  # "" when no older page


def flow_id(gym_id: str) -> str:
    return f"gym-{gym_id}"


class GymService:
    def __init__(self, server_address: str, cache_dir: str) -> None:
        self._address = server_address
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([GYM_FLOW], allow_async_handlers=True)
        self._worker = AsyncWorker(registry, self._cache, WorkerOptions(server_address=server_address))
        self._client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._task:
            await self._task
        await self._client.close()
        self._cache.close()

    # --- gym lifecycle -------------------------------------------------
    async def open_gym(self, gym_id: str, gym_name: str) -> None:
        opening = GymOpening(gym_id, gym_name)
        try:
            await self._client.start_flow(
                GYM_FLOW, flow_id(gym_id), opening,
                StartFlowOptions(request_id=f"open-{gym_id}", ignore_already_started=True,
                                 id_reuse_policy=IdReusePolicy.DISALLOW))
        except FlowAlreadyStartedError as error:
            raise ValueError(f"gym {gym_id} already exists") from error

    async def close_gym(self, gym_id: str) -> None:
        await self._call(GYM_FLOW.close_gym, gym_id, None)
        await self._client.wait_for_flow(flow_id(gym_id), timedelta(seconds=30))

    # --- members ---------------------------------------------------------
    async def register_member(self, gym_id: str, request: RegisterMember) -> MemberResult:
        key = normalize_card(request.card_number)
        return await self._call(GYM_FLOW.register_member, gym_id, request, self._member_options(key))

    async def update_member(self, gym_id: str, request: UpdateMember) -> MemberResult:
        key = normalize_card(request.card_number)
        return await self._call(GYM_FLOW.update_member, gym_id, request, self._member_options(key))

    async def get_member(self, gym_id: str, card_number: str) -> Member | None:
        key = normalize_card(card_number)
        if not key:
            return None
        try:
            values = await self._client.get_attributes(flow_id(gym_id), MEMBERS.instance(key))
        except FlowNotFoundError as error:
            raise UnknownGym(gym_id) from error
        return values.get(MEMBERS.instance(key))

    # --- check-ins -------------------------------------------------------
    async def record_check_in(self, gym_id: str, card_number: str, at: str) -> str:
        return await self._call(GYM_FLOW.record_check_in, gym_id, CheckInRequest(card_number, at))

    async def get_check_in_page(self, gym_id: str, token: str = CURRENT) -> LogPage:
        """Newest-first page. Archived pages never change; 'current' grows."""
        if not valid_token(token):
            raise ValueError("bad page token")
        try:
            values = await self._client.get_attributes(flow_id(gym_id), CHUNKS.instance(token))
        except FlowNotFoundError as error:
            raise UnknownGym(gym_id) from error
        chunk: CheckInChunk | None = values.get(CHUNKS.instance(token))
        if chunk is None:
            if token == CURRENT:
                return LogPage([], "")
            raise ValueError("page not found")
        return LogPage(list(reversed(chunk.entries[:PAGE_SIZE])), chunk.older_token)

    # --- internals -------------------------------------------------------
    @staticmethod
    def _member_options(key: str) -> RPCInvokeOptions:
        if not key:
            return RPCInvokeOptions()
        return RPCInvokeOptions(lock_attribute_map_instances=(MEMBERS.lock(key),),
                                load_attribute_map_instances=(MEMBERS.load(key),))

    async def _call(self, method, gym_id, payload, options: RPCInvokeOptions | None = None):  # type: ignore[no-untyped-def]
        # Lock conflict = same member being changed concurrently: bounded retry,
        # then ask the caller to try again.
        for attempt in range(4):
            try:
                kwargs = {"options": options} if options else {}
                return await self._client.invoke_rpc(method, flow_id(gym_id), payload, **kwargs)
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError) as error:
                raise UnknownGym(gym_id) from error
        raise TryAgain("member is being updated by another desk")

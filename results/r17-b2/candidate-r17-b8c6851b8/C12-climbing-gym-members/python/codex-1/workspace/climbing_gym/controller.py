import argparse
import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from random import uniform
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowClosingError,
    FlowInfo,
    FlowNotActiveOrNotFoundError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StopFlowOptions,
    StopType,
    WorkerOptions,
    open_blob_cache,
)

from .process import (
    CHECK_INS,
    CURRENT_CHUNK,
    LOG_HEAD,
    MEMBERS,
    PAGE_SIZE,
    CheckIn,
    GymFlow,
    Member,
    MemberUpdate,
    bounded_text,
    card_key,
)


@dataclass(frozen=True)
class GymRun:
    flow_id: str
    run_id: str


@dataclass(frozen=True)
class PageCursor:
    gym: GymRun
    before: int  # Exclusive, one-based sequence.


@dataclass(frozen=True)
class CheckInPage:
    entries: tuple[CheckIn, ...]
    cursor: PageCursor
    next_cursor: PageCursor | None


class MemberAlreadyExistsError(Exception):
    pass


class MemberNotFoundError(Exception):
    pass


class GymClosedError(Exception):
    pass


def member_write_options(card_number: str, request_id: str | None) -> RPCInvokeOptions:
    key = card_key(card_number)
    return RPCInvokeOptions(
        request_id=request_id,
        lock_attribute_map_instances=(MEMBERS.lock(key),),
        load_attribute_map_instances=(MEMBERS.load(key),),
    )


class GymController:
    def __init__(self, client: AsyncClient, flow: GymFlow) -> None:
        self.client = client
        self.flow = flow

    async def open_gym(self, gym_id: str, *, request_id: str | None = None) -> GymRun:
        flow_id = f"gym-{bounded_text(gym_id, 'Gym ID', 128)}"
        run_id = await self.client.start_flow(
            self.flow,
            flow_id,
            None,
            StartFlowOptions(
                request_id=request_id,
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            ),
        )
        return GymRun(flow_id, run_id)

    async def status(self, gym: GymRun) -> FlowInfo:
        return await self.client.describe_flow(gym.flow_id, run_id=gym.run_id)

    async def close_gym(self, gym: GymRun) -> FlowStatus:
        try:
            await self.client.stop_flow(
                gym.flow_id,
                StopFlowOptions(type=StopType.GRACEFUL_COMPLETE),
                run_id=gym.run_id,
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            # A repeated close can find the same run already closing or closed.
            pass
        result = await self.client.wait_for_flow(
            gym.flow_id, timedelta(seconds=30), run_id=gym.run_id
        )
        return result.status

    async def _require_open(self, gym: GymRun) -> None:
        if (await self.status(gym)).status is not FlowStatus.RUNNING:
            raise GymClosedError(gym.flow_id)

    async def register_member(
        self, gym: GymRun, member: Member, *, request_id: str | None = None
    ) -> Member:
        result = await self.client.invoke_rpc(
            self.flow.register_member,
            gym.flow_id,
            member,
            run_id=gym.run_id,
            options=member_write_options(member.card_number, request_id),
        )
        if result is None:
            raise MemberAlreadyExistsError(member.card_number)
        return result

    async def get_member(self, gym: GymRun, card_number: str) -> Member | None:
        await self._require_open(gym)
        key = MEMBERS.instance(card_key(card_number))
        values = await self.client.get_attributes(gym.flow_id, key, run_id=gym.run_id)
        return values.get(key)

    async def update_member(
        self, gym: GymRun, update: MemberUpdate, *, request_id: str | None = None
    ) -> Member:
        result = await self.client.invoke_rpc(
            self.flow.update_member,
            gym.flow_id,
            update,
            run_id=gym.run_id,
            options=member_write_options(update.card_number, request_id),
        )
        if result is None:
            raise MemberNotFoundError(update.card_number)
        return result

    async def record_check_in(
        self, gym: GymRun, card_number: str, *, request_id: str | None = None
    ) -> CheckIn:
        options = RPCInvokeOptions(request_id=request_id if request_id is not None else str(uuid4()))
        retries = 0
        while True:
            try:
                return await self.client.invoke_rpc(
                    self.flow.record_check_in,
                    gym.flow_id,
                    card_number,
                    run_id=gym.run_id,
                    options=options,
                )
            except RpcLockConflictError:
                if retries == 7:
                    raise
                await asyncio.sleep(uniform(0, min(0.5, 0.02 * 2**retries)))
                retries += 1

    async def list_check_ins(
        self, gym: GymRun, cursor: PageCursor | None = None
    ) -> CheckInPage:
        if cursor is not None and cursor.gym != gym:
            raise ValueError("Page cursor belongs to a different gym run")
        await self._require_open(gym)
        current = CHECK_INS.instance(CURRENT_CHUNK)
        values = await self.client.get_attributes(
            gym.flow_id, LOG_HEAD, current, run_id=gym.run_id
        )
        head = values.get(LOG_HEAD)
        count = head.count if head is not None else 0
        before = count + 1 if cursor is None else cursor.before
        if type(before) is not int or not 1 <= before <= count + 1:
            raise ValueError("Page cursor is outside the log")

        # Zero-based half-open range within the snapshot selected by the cursor.
        end = before - 1
        start = max(0, end - PAGE_SIZE)
        page_cursor = PageCursor(gym, before)
        if start == end:
            return CheckInPage((), page_cursor, None)

        chunk_indices = range(start // PAGE_SIZE, (end - 1) // PAGE_SIZE + 1)
        sealed_count = count // PAGE_SIZE
        archived_keys = {
            index: CHECK_INS.instance(str(index))
            for index in chunk_indices
            if index < sealed_count
        }
        if archived_keys:
            # Sealed chunks are immutable, so this second read still agrees
            # with the head and live chunk captured above.
            archived = await self.client.get_attributes(
                gym.flow_id, *archived_keys.values(), run_id=gym.run_id
            )
        entries: list[CheckIn] = []
        for index in chunk_indices:
            key = archived_keys.get(index)
            chunk = values[current] if key is None else archived[key]
            offset = index * PAGE_SIZE
            entries.extend(chunk[max(0, start - offset):end - offset])

        next_cursor = PageCursor(gym, start + 1) if start else None
        return CheckInPage(tuple(reversed(entries)), page_cursor, next_cursor)


@asynccontextmanager
async def run_controller(
    address: str, cache_directory: str | Path
) -> AsyncIterator[GymController]:
    flow = GymFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(str(cache_directory), 64 * 1024 * 1024))
    try:
        async with AsyncClient(registry, cache, ClientOptions(server_address=address)) as client:
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=address,
                    pull=PullWorkerOptions(max_concurrent_tasks=16),
                ),
            )
            worker_task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=15)
                yield GymController(client, flow)
            finally:
                try:
                    await worker.close()
                finally:
                    await worker_task
    finally:
        cache.close()


async def demo(address: str, cache_directory: Path) -> None:
    async with run_controller(address, cache_directory) as controller:
        gym = await controller.open_gym(f"demo-{uuid4().hex}")
        print(gym, (await controller.status(gym)).status.value)
        try:
            member = Member(" abc-12345", "Riley Chen", "Standard", date.today().isoformat(), False)
            print("Registered", await controller.register_member(gym, member))
            print("Lookup", await controller.get_member(gym, "ABC-12345"))
            print("Updated", await controller.update_member(
                gym, MemberUpdate(" Abc-12345 ", tier="Plus", belay_certified=True)
            ))
            print("Checked in", await controller.record_check_in(gym, "abc-12345"))
            page = await controller.list_check_ins(gym)
            print("Log", page.entries)
            print("Reread", (await controller.list_check_ins(gym, page.cursor)).entries)
        finally:
            print("Gym status", (await controller.close_gym(gym)).value)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the climbing gym workflow on local Dex")
    parser.add_argument("--address", required=True, help="Dex gRPC address")
    parser.add_argument("--cache-directory", type=Path, default=Path(".dex-gym-cache"))
    args = parser.parse_args()
    asyncio.run(demo(args.address, args.cache_directory))

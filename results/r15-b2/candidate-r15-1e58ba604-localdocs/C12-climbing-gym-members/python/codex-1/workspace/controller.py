"""Python controller and local demonstration for the climbing gym Flow."""

import argparse
import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from datetime import timedelta
from pathlib import Path
from random import uniform
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowInfo,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from gym_flow import (
    CHECK_INS,
    GYM_FLOW,
    MEMBERS,
    CheckIn,
    CheckInPage,
    Member,
    MemberChange,
    MemberPatch,
    PageCursor,
    canonical_card,
    chunk_numbers,
    member_key,
)


@dataclass(frozen=True)
class Gym:
    flow_id: str
    run_id: str


def gym_flow_id(gym_id: str) -> str:
    if not gym_id.strip() or len(gym_id.encode("utf-8")) > 200:
        raise ValueError("Gym ID must contain 1 to 200 UTF-8 bytes")
    return f"climbing-gym-{gym_id}"


def member_options(
    card_number: str, *, write: bool = False, request_id: str | None = None
) -> RPCInvokeOptions:
    key = member_key(card_number)
    return RPCInvokeOptions(
        load_attribute_map_instances=(MEMBERS.load(key),),
        lock_attribute_map_instances=(MEMBERS.lock(key),) if write else (),
        request_id=request_id,
    )


def action_request_id(action: str, request_id: str | None) -> str | None:
    if request_id is None:
        return None
    if not request_id:
        raise ValueError("Request ID must be nonempty")
    return f"{action}:{request_id}"


class GymController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def join(self, gym_id: str, *, request_id: str | None = None) -> Gym:
        flow_id = gym_flow_id(gym_id)
        run_id = await self.client.start_flow(
            GYM_FLOW,
            flow_id,
            None,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=request_id,
                ignore_already_started=request_id is not None,
            ),
        )
        return Gym(flow_id, run_id)

    async def status(self, gym_id: str) -> FlowInfo:
        return await self.client.describe_flow(gym_flow_id(gym_id))

    async def leave(self, gym: Gym) -> FlowStatus:
        await self.client.invoke_rpc(
            GYM_FLOW.leave_chain, gym.flow_id, run_id=gym.run_id,
            options=RPCInvokeOptions(request_id="leave-chain"),
        )
        result = await self.client.wait_for_flow(gym.flow_id, timedelta(seconds=20))
        return result.status

    async def register_member(
        self, gym: Gym, member: Member, *, request_id: str | None = None
    ) -> MemberChange:
        options = member_options(
            member.card_number, write=True, request_id=action_request_id("register", request_id)
        )
        return await self.client.invoke_rpc(
            GYM_FLOW.register_member, gym.flow_id, member, run_id=gym.run_id,
            options=options,
        )

    async def lookup_member(self, gym: Gym, card_number: str) -> Member | None:
        return await self.client.invoke_rpc(
            GYM_FLOW.lookup_member, gym.flow_id, card_number, run_id=gym.run_id,
            options=member_options(card_number),
        )

    async def update_member(
        self, gym: Gym, patch: MemberPatch, *, request_id: str | None = None
    ) -> MemberChange:
        options = member_options(
            patch.card_number, write=True, request_id=action_request_id("update", request_id)
        )
        return await self.client.invoke_rpc(
            GYM_FLOW.update_member, gym.flow_id, patch, run_id=gym.run_id,
            options=options,
        )

    async def check_in(
        self, gym: Gym, card_number: str, *, request_id: str | None = None
    ) -> CheckIn:
        card = canonical_card(card_number)
        options = RPCInvokeOptions(
            request_id=action_request_id("check-in", request_id) or f"check-in:{uuid4().hex}"
        )
        attempts = 16
        for attempt in range(attempts):
            try:
                return await self.client.invoke_rpc(
                    GYM_FLOW.record_check_in, gym.flow_id, card, run_id=gym.run_id, options=options,
                )
            except RpcLockConflictError:
                if attempt == attempts - 1:
                    raise
                backoff = min(0.3, 0.01 * (2 ** attempt))
                await asyncio.sleep(uniform(backoff / 2, backoff))
        raise AssertionError("Unreachable check-in retry exit")

    async def check_in_page(self, gym: Gym, cursor: PageCursor | None = None) -> CheckInPage:
        if cursor is None:
            cursor = await self.client.invoke_rpc(
                GYM_FLOW.newest_cursor, gym.flow_id, run_id=gym.run_id,
            )
        if cursor.run_id != gym.run_id or cursor.end_sequence < 0:
            raise ValueError("Check-in page cursor does not match this gym run")
        loads = tuple(CHECK_INS.load(str(i)) for i in chunk_numbers(cursor.end_sequence))
        return await self.client.invoke_rpc(
            GYM_FLOW.read_check_ins, gym.flow_id, cursor, run_id=gym.run_id,
            options=RPCInvokeOptions(load_attribute_map_instances=loads),
        )


@asynccontextmanager
async def serve_controller(address: str, cache_dir: Path) -> AsyncIterator[GymController]:
    """Run a pull Worker and give the caller a controller using the same registry."""
    registry = Registry([GYM_FLOW])
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 64 * 1024 * 1024))
    try:
        async with AsyncClient(registry, cache, ClientOptions(server_address=address)) as client:
            worker = AsyncWorker(
                registry, cache,
                WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
            )
            worker_task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=15)
                yield GymController(client)
            finally:
                try:
                    await worker.close()
                finally:
                    await worker_task
    finally:
        cache.close()


async def demo(address: str, gym_id: str, cache_dir: Path) -> None:
    async with serve_controller(address, cache_dir) as controller:
        gym = await controller.join(gym_id)
        registered = await controller.register_member(
            gym, Member(" abc-12345", "Morgan Lee", "Standard", "2026-01-15", False)
        )
        found = await controller.lookup_member(gym, "ABC-12345")
        updated = await controller.update_member(gym, MemberPatch("abc-12345 ", belay_certified=True))
        checked_in = await controller.check_in(gym, "ABC-12345")
        page = await controller.check_in_page(gym)
        reopened_page = await controller.check_in_page(gym, page.cursor)
        closed = await controller.leave(gym)
        status = await controller.status(gym_id)
        print(json.dumps({
            "gym": asdict(gym),
            "registered": asdict(registered),
            "found": asdict(found) if found else None,
            "updated": asdict(updated),
            "check_in": asdict(checked_in),
            "page": asdict(page),
            "page_repeated": page == reopened_page,
            "leave_result": closed.name,
            "status": status.status.name,
        }, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Exercise all climbing gym actions against local Dex")
    parser.add_argument("--address", required=True, help="Dex gRPC address")
    parser.add_argument("--gym-id", default=f"demo-{uuid4().hex}")
    parser.add_argument("--cache-dir", type=Path, default=Path(".local/demo-cache"))
    arguments = parser.parse_args()
    asyncio.run(demo(arguments.address, arguments.gym_id, arguments.cache_dir))

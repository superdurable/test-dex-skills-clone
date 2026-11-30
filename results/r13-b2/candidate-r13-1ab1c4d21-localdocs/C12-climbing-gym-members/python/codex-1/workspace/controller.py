"""Local command-line controller and pull worker for the Gym Flow."""

import argparse
import asyncio
import json
import signal
from base64 import urlsafe_b64encode
from dataclasses import asdict, is_dataclass
from datetime import datetime, timedelta
from enum import Enum
from random import uniform

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowInfo,
    FlowNotActiveOrNotFoundError,
    FlowStatus,
    PullWorkerOptions,
    RPCInvokeOptions,
    Registry,
    RpcLockConflictError,
    StopFlowOptions,
    StopType,
    WorkerOptions,
    open_blob_cache,
)

from gym_flow import (
    LOG_CHUNKS,
    MEMBERS,
    CheckIn,
    CheckInPage,
    Gym,
    LogPosition,
    Member,
    MemberEdit,
    chunk_index,
    member_key,
    page_start,
    validate_member,
)

GYM = Gym()
REGISTRY = Registry([GYM])


def flow_id(gym_id: str) -> str:
    if not gym_id.strip() or len(gym_id.encode()) > 128:
        raise ValueError("Gym ID must be nonblank and at most 128 UTF-8 bytes.")
    encoded = urlsafe_b64encode(gym_id.encode()).decode("ascii").rstrip("=")
    return f"gym-{encoded}"


def member_options(card_number: str, *, write: bool = False) -> RPCInvokeOptions:
    key = member_key(card_number)
    return RPCInvokeOptions(
        load_attribute_map_instances=(MEMBERS.load(key),),
        lock_attribute_map_instances=(MEMBERS.lock(key),) if write else (),
    )


class GymController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def join(self, gym_id: str) -> str:
        return await self.client.start_flow(GYM, flow_id(gym_id), None)

    async def status(self, gym_id: str) -> FlowInfo:
        return await self.client.describe_flow(flow_id(gym_id))

    async def leave(self, gym_id: str) -> FlowStatus:
        gym = flow_id(gym_id)
        try:
            await self.client.stop_flow(gym, StopFlowOptions(type=StopType.GRACEFUL_COMPLETE))
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            # Closing or already closed. Read the terminal result below.
            pass
        closed = await self.client.wait_for_flow(gym, timedelta(seconds=20))
        return closed.status

    async def register(self, gym_id: str, member: Member) -> Member:
        validate_member(member)
        registered = await self.client.invoke_rpc(
            GYM.register_member, flow_id(gym_id), member,
            options=member_options(member.card_number, write=True),
        )
        if registered is None:
            raise ValueError("This card is already registered at this gym.")
        return registered

    async def lookup(self, gym_id: str, card_number: str) -> Member | None:
        return await self.client.invoke_rpc(
            GYM.get_member, flow_id(gym_id), card_number,
            options=member_options(card_number),
        )

    async def update(self, gym_id: str, edit: MemberEdit) -> Member:
        edit.changes()
        member = await self.client.invoke_rpc(
            GYM.update_member, flow_id(gym_id), edit,
            options=member_options(edit.card_number, write=True),
        )
        if member is None:
            raise ValueError("This card is not registered at this gym.")
        return member

    async def check_in(self, gym_id: str, card_number: str, request_id: str | None = None) -> CheckIn:
        if request_id is not None and not 1 <= len(request_id.encode()) <= 128:
            raise ValueError("Check-in request ID must be 1–128 UTF-8 bytes.")
        options = RPCInvokeOptions(
            load_attribute_map_instances=(MEMBERS.load(member_key(card_number)),),
            request_id=None if request_id is None else f"check-in:{request_id}",
        )
        gym = flow_id(gym_id)
        max_attempts = 20
        for attempt in range(max_attempts):
            try:
                entry = await self.client.invoke_rpc(GYM.check_in, gym, card_number, options=options)
                if entry is None:
                    raise ValueError("This card is not registered at this gym.")
                return entry
            except RpcLockConflictError:
                if attempt + 1 == max_attempts:
                    raise
                await asyncio.sleep(uniform(0.01, min(0.02 * (attempt + 1), 0.25)))
        raise AssertionError("Check-in retry loop exhausted.")

    async def log(self, gym_id: str, page_token: str | None = None) -> CheckInPage:
        gym = flow_id(gym_id)
        position = (
            await self.client.invoke_rpc(GYM.get_log_position, gym)
            if page_token is None
            else LogPosition.from_token(page_token)
        )
        chunks = (
            tuple(
                LOG_CHUNKS.load(str(index))
                for index in range(chunk_index(page_start(position.end)), chunk_index(position.end) + 1)
            )
            if position.end else ()
        )
        return await self.client.invoke_rpc(
            GYM.get_checkin_page, gym, position.end,
            run_id=position.run_id,
            options=RPCInvokeOptions(load_attribute_map_instances=chunks),
        )


def parser() -> argparse.ArgumentParser:
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument("--address", required=True, help="Dex gRPC address, e.g. 127.0.0.1:18901")
    commands = arguments.add_subparsers(dest="action", required=True)
    commands.add_parser("worker", help="Run the Dex pull worker")
    for action in ("join", "status", "leave", "register", "lookup", "update", "check-in", "log"):
        command = commands.add_parser(action)
        command.add_argument("gym")
        if action in ("register", "lookup", "update", "check-in"):
            command.add_argument("card")
        if action in ("register", "update"):
            required = action == "register"
            command.add_argument("--name", required=required)
            command.add_argument("--tier", required=required)
            command.add_argument("--waiver-date", required=required, help="YYYY-MM-DD")
            command.add_argument(
                "--belay-certified", action=argparse.BooleanOptionalAction,
                required=required, default=None,
            )
        if action == "check-in":
            command.add_argument("--request-id")
        if action == "log":
            command.add_argument("--page-token")
    return arguments


async def serve_worker(address: str, cache: BlobCache) -> None:
    worker = AsyncWorker(
        REGISTRY, cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)),
    )
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stopping.set)

    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopping.wait())
    try:
        await worker.wait_pull_registered(timeout=15)
        print("Gym worker ready", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        try:
            await worker.close()
        finally:
            await worker_task


async def dispatch(controller: GymController, args: argparse.Namespace):
    match args.action:
        case "join":
            return {"run_id": await controller.join(args.gym)}
        case "status":
            return await controller.status(args.gym)
        case "leave":
            return {"status": await controller.leave(args.gym)}
        case "register":
            return await controller.register(args.gym, Member(
                args.card, args.name, args.tier, args.waiver_date, args.belay_certified,
            ))
        case "lookup":
            return await controller.lookup(args.gym, args.card)
        case "update":
            return await controller.update(args.gym, MemberEdit(
                args.card, args.name, args.tier, args.waiver_date, args.belay_certified,
            ))
        case "check-in":
            return await controller.check_in(args.gym, args.card, args.request_id)
        case "log":
            return await controller.log(args.gym, args.page_token)
    raise AssertionError(f"Unknown action {args.action}")


def json_value(value):
    if is_dataclass(value):
        return asdict(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Enum):
        return value.value
    raise TypeError(f"Unsupported JSON value {type(value).__name__}")


async def run(args: argparse.Namespace) -> None:
    cache_name = "worker-cache" if args.action == "worker" else "client-cache"
    cache = open_blob_cache(BlobCacheConfig(f".local/{cache_name}", 1 << 28))
    try:
        if args.action == "worker":
            await serve_worker(args.address, cache)
            return
        client = AsyncClient(REGISTRY, cache, ClientOptions(server_address=args.address))
        try:
            async with asyncio.timeout(35):
                result = await dispatch(GymController(client), args)
            print(json.dumps(result, default=json_value, ensure_ascii=False))
        finally:
            await client.close()
    finally:
        cache.close()


def main() -> None:
    arguments = parser()
    args = arguments.parse_args()
    try:
        asyncio.run(run(args))
    except RpcLockConflictError as error:
        arguments.exit(75, f"Busy. Retry the same operation. {error}\n")
    except (DexServiceError, ValueError, TimeoutError) as error:
        arguments.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

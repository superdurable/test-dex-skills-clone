"""CLI and asynchronous controller for the room Flow."""

import argparse
import asyncio
from collections.abc import AsyncIterator
from dataclasses import asdict
from datetime import datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
import sys
from uuid import uuid4

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    AttributeMatch,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowConfig,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WaitForAttributeOptions,
    WorkerOptions,
    open_blob_cache,
)

from .room_flow import (
    REGISTRATION,
    REVISION,
    ROOM,
    Registration,
    Room,
    RoomEdit,
    RoomFlow,
    RoomStatus,
)


class RoomConflict(Exception):
    pass


def json_value(value: object) -> str:
    return json.dumps(value, default=datetime.isoformat, ensure_ascii=False, sort_keys=True)


def digest(value: object) -> str:
    return sha256(json_value(value).encode()).hexdigest()


def room_id(hotel_code: str, room_number: str) -> str:
    if not hotel_code.strip() or not room_number.strip():
        raise ValueError("Hotel code and room number must be nonempty")
    return "room-" + digest([hotel_code, room_number])


def transient(error: DexServiceError) -> bool:
    return error.code.name in {"UNAVAILABLE", "DEADLINE_EXCEEDED"}


class RoomController:
    def __init__(self, client: AsyncClient, flow: RoomFlow, *, project_sql: bool = True):
        self.client = client
        self.flow = flow
        self.project_sql = project_sql

    async def register(self, request: Registration) -> Room:
        if not request.rate_class.strip():
            raise ValueError("Rate class must be nonempty")
        if request.last_cleaned_at is not None and request.last_cleaned_at.utcoffset() is None:
            raise ValueError("Last cleaned time must include a timezone")
        flow_id = room_id(request.hotel_code, request.room_number)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id="register-" + digest(asdict(request)),
            config_override=FlowConfig(attribute_store_names=["rooms"] if self.project_sql else []),
        ).with_attribute(REGISTRATION, request)
        try:
            run_id = await self.client.start_flow(self.flow, flow_id, request, options)
        except FlowAlreadyStartedError:
            run_id = (await self.client.describe_flow(flow_id)).run_id
        except DexServiceError as error:
            if not transient(error):
                raise
            raise RoomConflict(
                "Registration outcome is unknown. Retry with the same details."
            ) from error

        snapshot = await self.client.get_attributes(flow_id, REGISTRATION, ROOM, run_id=run_id)
        if snapshot.get(REGISTRATION) != request:
            raise RoomConflict("Room already registered with different details.")
        room = snapshot.get(ROOM)
        if room is not None:
            return room
        try:
            await self._wait_for_revision(flow_id, 0, seconds=30)
        except (RequestTimeoutError, LongPollTimeoutError) as error:
            raise RoomConflict("Registration is pending. Retry with the same details.") from error
        return await self._get_room(flow_id)

    async def get(self, hotel_code: str, room_number: str) -> Room:
        return await self._get_room(room_id(hotel_code, room_number))

    async def edit(
        self, hotel_code: str, room_number: str, change: RoomEdit, *, request_id: str | None = None
    ) -> Room:
        operation = request_id or uuid4().hex
        flow_id = room_id(hotel_code, room_number)
        options = RPCInvokeOptions(request_id="edit-" + digest([operation, asdict(change)]))
        try:
            outcome = await self.client.invoke_rpc(self.flow.edit_room, flow_id, change, options=options)
        except RpcLockConflictError as error:
            raise RoomConflict("Room is busy. Refresh and try again.") from error
        except DexServiceError as error:
            if not transient(error):
                raise
            raise RoomConflict(
                f"Edit outcome is unknown. Repeat the same edit with --request-id {operation}."
            ) from error
        if outcome.conflict is not None:
            raise RoomConflict(outcome.conflict)
        if outcome.room is None:
            raise RuntimeError("Committed edit returned no room")
        return outcome.room

    async def watch(self, hotel_code: str, room_number: str) -> AsyncIterator[Room]:
        flow_id = room_id(hotel_code, room_number)
        last_seen = 0
        while True:
            try:
                if last_seen:
                    await self._wait_for_revision(flow_id, last_seen, seconds=30)
                current = await self._get_room(flow_id)
            except (RequestTimeoutError, LongPollTimeoutError):
                continue
            except DexServiceError as error:
                if not transient(error):
                    raise
                await asyncio.sleep(1)
                continue
            if current.revision > last_seen:
                last_seen = current.revision
                yield current

    async def _get_room(self, flow_id: str) -> Room:
        room = (await self.client.get_attributes(flow_id, ROOM)).get(ROOM)
        if room is None:
            raise RoomConflict("Registration is pending. Try again.")
        return room

    async def _wait_for_revision(self, flow_id: str, last_seen: int, *, seconds: int) -> int:
        return await self.client.wait_for_attribute_match(
            flow_id,
            REVISION,
            AttributeMatch.greater_than(last_seen),
            WaitForAttributeOptions(request_timeout=timedelta(seconds=seconds)),
        )


async def run_worker(address: str, cache_path: str) -> None:
    url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker")
    async with httpx.AsyncClient(base_url=url, timeout=None) as http:
        cache = open_blob_cache(BlobCacheConfig(cache_path, 1 << 28))
        registry = Registry([RoomFlow(http)], allow_async_handlers=True)
        worker = AsyncWorker(
            registry,
            cache,
            WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=24, reserved_rpc_tasks=4),
            ),
        )
        stopped = asyncio.Event()
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(signum, stopped.set)
        task = asyncio.create_task(worker.start())
        stop_task = asyncio.create_task(stopped.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print("Room Worker ready", flush=True)
            await asyncio.wait((task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
            try:
                await worker.close()
                await task
            finally:
                cache.close()
                for signum in (signal.SIGINT, signal.SIGTERM):
                    loop.remove_signal_handler(signum)


def timestamp(value: str) -> datetime:
    try:
        result = datetime.fromisoformat(value)
        if result.utcoffset() is not None:
            return result
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use an ISO 8601 timestamp with a timezone")


def argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=os.getenv("ROOM_CACHE_DIR", ".room-cache"))
    subcommands = parser.add_subparsers(dest="action", required=True)
    subcommands.add_parser("worker", help="Run the room Flow Worker")

    for command in ("register", "edit", "get", "watch"):
        sub = subcommands.add_parser(command)
        sub.add_argument("hotel_code")
        sub.add_argument("room_number")
        if command in {"register", "edit"}:
            sub.add_argument(
                "--status", type=RoomStatus, choices=list(RoomStatus),
                required=command == "register",
            )
            sub.add_argument("--rate-class", required=command == "register")
            sub.add_argument("--notes", default="" if command == "register" else None)
            cleaning = sub.add_mutually_exclusive_group()
            cleaning.add_argument("--last-cleaned-at", type=timestamp)
            if command == "edit":
                cleaning.add_argument("--clear-last-cleaned", action="store_true")
                sub.add_argument("--expected-revision", type=int, required=True)
                sub.add_argument("--request-id", help="Reuse this ID when retrying the same edit")
            else:
                sub.add_argument(
                    "--without-sql", action="store_true",
                    help="For a local Dex server without the rooms store",
                )
    return parser


def print_room(room: Room) -> None:
    print(json_value(asdict(room)), flush=True)


async def dispatch(args: argparse.Namespace) -> None:
    if args.action == "worker":
        await run_worker(args.dex_address, str(Path(args.cache_dir) / "worker"))
        return

    cache = open_blob_cache(BlobCacheConfig(str(Path(args.cache_dir) / "client"), 1 << 28))
    flow = RoomFlow()
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
    try:
        controller = RoomController(client, flow, project_sql=not getattr(args, "without_sql", False))
        identity = (args.hotel_code, args.room_number)
        if args.action == "register":
            print_room(await controller.register(
                Registration(*identity, args.status, args.rate_class, args.notes, args.last_cleaned_at)
            ))
        elif args.action == "edit":
            change = RoomEdit(
                args.expected_revision, args.status, args.rate_class, args.notes,
                args.last_cleaned_at, args.clear_last_cleaned,
            )
            print_room(await controller.edit(*identity, change, request_id=args.request_id))
        elif args.action == "get":
            print_room(await controller.get(*identity))
        else:
            async for room in controller.watch(*identity):
                print_room(room)
    finally:
        try:
            await client.close()
        finally:
            cache.close()


def main() -> int:
    args = argument_parser().parse_args()
    try:
        asyncio.run(dispatch(args))
    except KeyboardInterrupt:
        return 130
    except RoomConflict as error:
        print(error, file=sys.stderr)
        return 2
    except (DexServiceError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

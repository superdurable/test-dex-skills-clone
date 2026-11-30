"""Worker entry point, Python client methods, and the room command line."""

import argparse
import asyncio
import json
import logging
import os
import signal
import sys
from collections.abc import AsyncIterator
from dataclasses import asdict
from datetime import timedelta
from uuid import uuid4

import grpc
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
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StepDurability,
    WaitForAttributeOptions,
    WorkerOptions,
    open_blob_cache,
)

from hotel_rooms.models import (
    RoomEdit,
    RoomIdentity,
    RoomRegistration,
    RoomState,
    RoomStatus,
    stable_digest,
)
from hotel_rooms.room_flow import HotelRoomFlow, ORIGINAL_REGISTRATION, REVISION, ROOM_STATE

SERVER_DEFAULT = "127.0.0.1:8801"
WATCH_WAIT = WaitForAttributeOptions(request_timeout=timedelta(seconds=30))
TRANSIENT = {grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED}


class RoomError(Exception):
    """An application error that can be reported directly to the caller."""


class RoomConflict(RoomError):
    """A registration mismatch or an edit that needs a fresh attempt."""


class RoomController:
    def __init__(self, client: AsyncClient, flow: HotelRoomFlow):
        self.client = client
        self.flow = flow

    async def register(self, registration: RoomRegistration) -> RoomState:
        flow_id = registration.flow_id
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id=f"register-{stable_digest(asdict(registration))}",
            config_override=FlowConfig(
                step_durability=StepDurability.SYNC, attribute_store_names=["rooms"]
            ),
        ).with_attribute(ORIGINAL_REGISTRATION, registration)

        try:
            async with asyncio.timeout(30):
                try:
                    await self.client.start_flow(self.flow, flow_id, registration, options)
                except FlowAlreadyStartedError:
                    existing = await self.client.get_attributes(flow_id, ORIGINAL_REGISTRATION)
                    if existing.get(ORIGINAL_REGISTRATION) != registration:
                        raise RoomConflict(
                            "Room already exists with different registration details."
                        ) from None

                await self.client.wait_for_attribute_match(
                    flow_id, REVISION, AttributeMatch.greater_than(0), WATCH_WAIT
                )
                return await self.get(registration)
        except (TimeoutError, RequestTimeoutError) as error:
            raise RoomError("Registration outcome is pending. Retry with the same details.") from error
        except FlowNotActiveOrNotFoundError as error:
            raise RoomError("Registration Flow became inactive before the room was ready.") from error
        except DexServiceError as error:
            if error.code not in TRANSIENT:
                raise
            raise RoomError("Registration outcome is pending. Retry with the same details.") from error

    async def get(self, identity: RoomIdentity) -> RoomState:
        try:
            async with asyncio.timeout(10):
                values = await self.client.get_attributes(identity.flow_id, ROOM_STATE)
        except FlowNotFoundError as error:
            raise RoomError("Room does not exist.") from error
        room = values.get(ROOM_STATE)
        if room is None:
            raise RoomError("Registration is still pending. Try again.")
        return room

    async def watch(self, identity: RoomIdentity) -> AsyncIterator[RoomState]:
        revision = 0
        while True:
            try:
                if revision:
                    await self.client.wait_for_attribute_match(
                        identity.flow_id, REVISION, AttributeMatch.greater_than(revision), WATCH_WAIT
                    )
                room = await self.get(identity)
            except RequestTimeoutError:
                continue
            except TimeoutError:
                await asyncio.sleep(1)
                continue
            except FlowNotActiveOrNotFoundError as error:
                raise RoomError("Room is unavailable for live updates.") from error
            except DexServiceError as error:
                if error.code not in TRANSIENT:
                    raise
                await asyncio.sleep(1)
                continue
            revision = room.revision
            yield room

    async def edit(
        self, identity: RoomIdentity, edit: RoomEdit, request_id: str
    ) -> RoomState:
        # Bind the idempotency key to the caller's patch as well as their request ID.
        operation_id = f"edit-{stable_digest([request_id, asdict(edit)])}"
        try:
            async with asyncio.timeout(20):
                result = await self.client.invoke_rpc(
                    self.flow.edit_room, identity.flow_id, edit,
                    options=RPCInvokeOptions(request_id=operation_id),
                )
        except RpcLockConflictError as error:
            raise RoomConflict("Room is busy. Reload it and try again.") from error
        except FlowNotActiveOrNotFoundError as error:
            raise RoomError("Room is unavailable for edits.") from error
        except TimeoutError as error:
            raise RoomError(f"Edit outcome is unknown. Retry with request ID {request_id}.") from error
        except DexServiceError as error:
            if error.code not in TRANSIENT:
                raise
            raise RoomError(f"Edit outcome is unknown. Retry with request ID {request_id}.") from error

        if result.conflict:
            raise RoomConflict(result.conflict)
        if result.room is None:
            raise RuntimeError("successful room edit returned no snapshot")
        return result.room

    async def sync(self, identity: RoomIdentity) -> RoomState:
        try:
            async with asyncio.timeout(20):
                room = await self.client.invoke_rpc(self.flow.sync_room, identity.flow_id)
        except RpcLockConflictError as error:
            raise RoomConflict("Room is busy. Try again.") from error
        except FlowNotActiveOrNotFoundError as error:
            raise RoomError("Room is unavailable for projection.") from error
        if room is None:
            raise RoomError("Registration is still pending. Try again.")
        return room


def registry_for(flow: HotelRoomFlow) -> Registry:
    return Registry([flow], allow_async_handlers=True)


async def run_worker(server: str, cache_path: str) -> None:
    services_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not services_url:
        raise RoomError("Set DEX_TEST_SERVICES_URL to the provided services base URL.")
    cache = open_blob_cache(BlobCacheConfig(cache_path, 64 << 20))
    try:
        async with httpx.AsyncClient(base_url=services_url) as provider:
            worker = AsyncWorker(
                registry_for(HotelRoomFlow(provider)),
                cache,
                WorkerOptions(
                    server_address=server,
                    pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4),
                ),
            )
            loop = asyncio.get_running_loop()
            stopping = asyncio.Event()
            signals = (signal.SIGINT, signal.SIGTERM)
            for sig in signals:
                loop.add_signal_handler(sig, stopping.set)

            worker_task = asyncio.create_task(worker.start())
            stop_task = asyncio.create_task(stopping.wait())
            try:
                await worker.wait_pull_registered(timeout=30)
                print(f"Hotel room Worker ready on {server}", flush=True)
                await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
            finally:
                stop_task.cancel()
                for sig in signals:
                    loop.remove_signal_handler(sig)
                await worker.close()
                await worker_task
    finally:
        cache.close()


def emit(room: RoomState) -> None:
    print(json.dumps(asdict(room), ensure_ascii=False), flush=True)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Manage live hotel rooms in Dex")
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", SERVER_DEFAULT))
    parser.add_argument("--cache", default=os.environ.get("ROOM_BLOB_CACHE", ".dex-blob-cache"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="start the room process Worker")
    register = commands.add_parser("register", help="register a room and wait for its durable record")
    edit = commands.add_parser("edit", help="apply a change to the displayed room revision")
    get = commands.add_parser("get", help="read the current room snapshot")
    watch = commands.add_parser("watch", help="print the current room and subsequent revisions")
    sync = commands.add_parser("sync", help="requeue SQL projection for the current snapshot")
    for command in (register, edit, get, watch, sync):
        command.add_argument("hotel_code")
        command.add_argument("room_number")
    for command in (register, edit):
        required = command is register
        command.add_argument("--status", type=RoomStatus, choices=list(RoomStatus), required=required)
        command.add_argument("--rate-class", required=required)
        command.add_argument("--housekeeping-notes", default="" if required else None)
    register.add_argument("--last-cleaned-at", help="ISO 8601 timestamp with time zone")
    date_edit = edit.add_mutually_exclusive_group()
    date_edit.add_argument("--last-cleaned-at", help="ISO 8601 timestamp with time zone")
    date_edit.add_argument("--clear-last-cleaned", action="store_true")
    edit.add_argument("--revision", type=int, required=True)
    edit.add_argument("--request-id", default=None, help="reuse to retry an uncertain edit")
    return parser.parse_args()


async def run_command(args: argparse.Namespace) -> None:
    if args.command == "worker":
        await run_worker(args.server, args.cache)
        return

    identity = RoomIdentity(args.hotel_code, args.room_number)
    flow = HotelRoomFlow()
    cache = open_blob_cache(BlobCacheConfig(args.cache, 64 << 20))
    try:
        async with AsyncClient(
            registry_for(flow), cache, ClientOptions(server_address=args.server)
        ) as client:
            controller = RoomController(client, flow)
            if args.command == "register":
                emit(await controller.register(RoomRegistration(
                    args.hotel_code, args.room_number, args.status,
                    args.rate_class, args.housekeeping_notes, args.last_cleaned_at,
                )))
            elif args.command == "edit":
                patch = RoomEdit(
                    args.revision, args.status, args.rate_class,
                    args.housekeeping_notes, args.last_cleaned_at, args.clear_last_cleaned,
                )
                emit(await controller.edit(identity, patch, args.request_id or uuid4().hex))
            elif args.command == "get":
                emit(await controller.get(identity))
            elif args.command == "sync":
                emit(await controller.sync(identity))
            elif args.command == "watch":
                async for room in controller.watch(identity):
                    emit(room)
    finally:
        cache.close()


def main() -> int:
    logging.basicConfig(level=logging.WARNING)
    try:
        asyncio.run(run_command(parse_args()))
    except RoomConflict as error:
        print(error, file=sys.stderr)
        return 3
    except (RoomError, DexServiceError, ValueError, TimeoutError) as error:
        print(str(error) or "Dex request timed out. Try again.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())

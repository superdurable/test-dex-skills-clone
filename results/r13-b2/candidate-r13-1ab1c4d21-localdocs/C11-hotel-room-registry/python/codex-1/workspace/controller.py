"""Trusted CLI and Python API for room registration, updates, and live reads."""

import argparse
import asyncio
from collections.abc import AsyncIterator
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
import os
import signal
import sys

import grpc
import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    AttributeMatch,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowConfig,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    RpcLockConflictError,
    RPCInvokeOptions,
    StartFlowOptions,
    StepDurability,
    WaitForAttributeOptions,
    WorkerOptions,
    open_blob_cache,
)

from room_flow import HotelRoom, HotelServices, ORIGINAL_REGISTRATION, REVISION, ROOM_STATE
from room_model import Registration, RoomDetails, RoomIdentity, RoomState, RoomUpdate, Status


class RoomError(Exception):
    pass


class RegistrationConflict(RoomError):
    pass


class RoomNotReady(RoomError):
    pass


class UpdateConflict(RoomError):
    pass


class RoomController:
    def __init__(self, client: AsyncClient, flow: HotelRoom, attribute_store: str | None = "rooms"):
        self.client = client
        self.flow = flow
        self.attribute_store = attribute_store

    async def register(self, request: Registration) -> RoomState:
        flow_id = request.room.flow_id
        canonical = json.dumps(asdict(request), sort_keys=True).encode()
        options = StartFlowOptions(
            request_id=f"register-{sha256(canonical).hexdigest()}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(
                step_durability=StepDurability.SYNC,
                attribute_store_names=[self.attribute_store] if self.attribute_store else [],
            ),
        ).with_attribute(ORIGINAL_REGISTRATION, request)
        try:
            async with asyncio.timeout(15):
                await self.client.start_flow(self.flow, flow_id, request, options)
        except FlowAlreadyStartedError as error:
            async with asyncio.timeout(10):
                values = await self.client.get_attributes(flow_id, ORIGINAL_REGISTRATION)
            if values.get(ORIGINAL_REGISTRATION) != request:
                raise RegistrationConflict(
                    "This room was registered with different details"
                ) from error

        try:
            await self._wait_for_revision(request.room, after=0, seconds=25)
        except RequestTimeoutError as error:
            raise RoomNotReady("Registration is pending. Retry with the same details") from error
        return await self.get(request.room)

    async def get(self, room: RoomIdentity) -> RoomState:
        try:
            async with asyncio.timeout(10):
                values = await self.client.get_attributes(room.flow_id, ROOM_STATE)
        except FlowNotFoundError as error:
            raise RoomError("Room has not been registered") from error
        state = values.get(ROOM_STATE)
        if state is None:
            raise RoomNotReady("Room registration is pending")
        return state

    async def update(
        self, room: RoomIdentity, update: RoomUpdate, *, request_id: str | None = None
    ) -> RoomState:
        try:
            async with asyncio.timeout(25):
                reply = await self.client.invoke_rpc(
                    self.flow.update_room,
                    room.flow_id,
                    update,
                    options=RPCInvokeOptions(request_id=request_id),
                )
        except RpcLockConflictError as error:
            raise UpdateConflict("Room is being edited. Reload and try again") from error
        if reply.error == "revision_conflict":
            raise UpdateConflict("Room changed. Reload and try again")
        if reply.error == "registration_pending":
            raise RoomNotReady("Room registration is pending. Try again")
        if reply.error is not None:
            raise ValueError(reply.error)
        if reply.room is None:
            raise RuntimeError("Update returned no room state")
        return reply.room

    async def _wait_for_revision(self, room: RoomIdentity, *, after: int, seconds: int) -> None:
        await self.client.wait_for_attribute_match(
            room.flow_id,
            REVISION,
            AttributeMatch.greater_than(after),
            WaitForAttributeOptions(request_timeout=timedelta(seconds=seconds)),
        )

    async def watch(self, room: RoomIdentity) -> AsyncIterator[RoomState]:
        state = await self.get(room)
        while True:
            yield state
            while True:
                try:
                    await self._wait_for_revision(room, after=state.revision, seconds=30)
                    state = await self.get(room)
                    break
                except (RequestTimeoutError, TimeoutError):
                    continue
                except DexServiceError as error:
                    if error.code != grpc.StatusCode.UNAVAILABLE:
                        raise
                    await asyncio.sleep(0.5)


async def run_worker(registry: Registry, cache: BlobCache, server: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server,
            pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4),
        ),
    )
    shutting_down = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, shutting_down.set)
    worker_task = asyncio.create_task(worker.start())
    shutdown_task = asyncio.create_task(shutting_down.wait())
    try:
        await worker.wait_pull_registered(timeout=15)
        print(f"Room worker ready (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        shutdown_task.cancel()
        try:
            await worker.close()
            await worker_task
        finally:
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.remove_signal_handler(sig)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--no-projection", action="store_true", help="For Dex without PostgreSQL")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    for name in ("register", "get", "update", "watch"):
        command = commands.add_parser(name)
        command.add_argument("hotel_code")
        command.add_argument("room_number")
        if name in ("register", "update"):
            command.add_argument(
                "--status", choices=[status.value for status in Status], required=name == "register"
            )
            command.add_argument("--rate-class", required=name == "register")
            command.add_argument("--housekeeping-notes")
            cleaned = command.add_mutually_exclusive_group()
            cleaned.add_argument("--last-cleaned-at")
            if name == "update":
                cleaned.add_argument("--clear-last-cleaned-at", action="store_true")
                command.add_argument("--revision", type=int, required=True)
                command.add_argument("--request-id")
    return parser


def emit(room: RoomState) -> None:
    print(json.dumps(asdict(room), ensure_ascii=False), flush=True)


async def main(args: argparse.Namespace) -> None:
    services_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not services_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")
    async with httpx.AsyncClient(base_url=services_url, trust_env=False) as http:
        flow = HotelRoom(HotelServices(http))
        registry = Registry([flow], allow_async_handlers=True)
        cache_dir = os.getenv("DEX_ROOM_CACHE_DIR", ".dex-room/cache")
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 128 << 20))
        try:
            if args.command == "worker":
                await run_worker(registry, cache, args.server)
                return
            options = ClientOptions(server_address=args.server)
            async with AsyncClient(registry, cache, options) as client:
                controller = RoomController(client, flow, None if args.no_projection else "rooms")
                room = RoomIdentity(args.hotel_code, args.room_number)
                if args.command == "register":
                    details = RoomDetails(
                        Status(args.status), args.rate_class, args.housekeeping_notes or "",
                        args.last_cleaned_at,
                    )
                    emit(await controller.register(Registration(room, details)))
                elif args.command == "get":
                    emit(await controller.get(room))
                elif args.command == "watch":
                    async for state in controller.watch(room):
                        emit(state)
                elif args.command == "update":
                    fields = ("status", "rate_class", "housekeeping_notes", "last_cleaned_at")
                    values = vars(args)
                    patch = {field: values[field] for field in fields if values[field] is not None}
                    if args.clear_last_cleaned_at:
                        patch["last_cleaned_at"] = None
                    update = RoomUpdate(args.revision, patch)
                    emit(await controller.update(room, update, request_id=args.request_id))
        finally:
            cache.close()


if __name__ == "__main__":
    try:
        asyncio.run(main(build_parser().parse_args()))
    except (RoomError, ValueError, DexServiceError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except TimeoutError:
        print("Dex request timed out. Check the current room state before retrying", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)

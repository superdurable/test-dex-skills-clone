"""CLI and async controller for hotel room actions."""

import argparse
import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory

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
from grpc import StatusCode

from room_flow import ORIGINAL, REVISION, ROOM_ATTRIBUTES, RoomFlow, RoomServices, read_room
from room_models import Registration, RoomId, RoomPatch, RoomState, RoomStatus


class RoomError(Exception):
    pass


class RegistrationConflict(RoomError):
    pass


class RevisionConflict(RoomError):
    pass


class RoomNotRegistered(RoomError):
    pass


class RegistrationPending(RoomError):
    pass


class RoomController:
    def __init__(self, client: AsyncClient, flow: RoomFlow, attribute_store: str = "room_states"):
        self.client = client
        self.flow = flow
        self.attribute_store = attribute_store

    async def register(self, request: Registration) -> RoomState:
        flow_id = request.room.flow_id
        stores = [] if self.attribute_store == "off" else [self.attribute_store]
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(attribute_store_names=stores),
        ).with_attribute(ORIGINAL, request)

        try:
            async with asyncio.timeout(55):
                try:
                    await self.client.start_flow(self.flow, flow_id, request, options)
                except FlowAlreadyStartedError:
                    values = await self.client.get_attributes(flow_id, ORIGINAL)
                    if values.get(ORIGINAL) != request:
                        raise RegistrationConflict(
                            "This room was already registered with different details."
                        ) from None

                values = await self.client.get_attributes(flow_id, *ROOM_ATTRIBUTES)
                state = read_room(values.get)
                if state is not None:
                    return state

                await self.client.wait_for_attribute_match(
                    flow_id, REVISION, AttributeMatch.greater_than(0),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=45)),
                )
                return await self.read(request.room)
        except (TimeoutError, LongPollTimeoutError, RequestTimeoutError) as error:
            raise RegistrationPending("Registration is unconfirmed. Retry with the same details.") from error

    async def read(self, room: RoomId) -> RoomState:
        try:
            async with asyncio.timeout(10):
                values = await self.client.get_attributes(room.flow_id, *ROOM_ATTRIBUTES)
        except FlowNotFoundError as error:
            raise RoomNotRegistered("Room is not registered.") from error
        state = read_room(values.get)
        if state is None:
            raise RegistrationPending("The room's registration is still pending.")
        return state

    async def update(
        self, room: RoomId, patch: RoomPatch, request_id: str | None = None
    ) -> RoomState:
        try:
            async with asyncio.timeout(20):
                result = await self.client.invoke_rpc(
                    self.flow.update_room, room.flow_id, patch,
                    options=RPCInvokeOptions(request_id=request_id),
                )
        except RpcLockConflictError as error:
            raise RevisionConflict("Room is being changed. Refresh and try again.") from error
        except FlowNotActiveOrNotFoundError as error:
            raise RoomNotRegistered("No active registration for this room.") from error
        if result.state is None:
            raise RegistrationPending("Registration is still pending. Try again.")
        if not result.applied:
            raise RevisionConflict(
                f"Room is at revision {result.state.revision}. Refresh and try again."
            )
        return result.state

    async def watch(self, room: RoomId) -> AsyncIterator[RoomState]:
        revision = 0
        while True:
            try:
                state = await self.read(room)
                if state.revision > revision:
                    revision = state.revision
                    yield state
                await self.client.wait_for_attribute_match(
                    room.flow_id, REVISION, AttributeMatch.greater_than(revision),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                )
            except (RequestTimeoutError, LongPollTimeoutError):
                continue
            except TimeoutError:
                await asyncio.sleep(1)
            except DexServiceError as error:
                if error.code != StatusCode.UNAVAILABLE:
                    raise
                await asyncio.sleep(1)

    async def refresh_projection(self, room: RoomId) -> None:
        try:
            async with asyncio.timeout(20):
                found = await self.client.invoke_rpc(self.flow.refresh_projection, room.flow_id)
        except RpcLockConflictError as error:
            raise RevisionConflict("Room is being changed. Try again.") from error
        if not found:
            raise RegistrationPending("The room's registration is still pending.")


@asynccontextmanager
async def application(*, worker: bool = False):
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    store = os.environ.get("DEX_ROOM_ATTRIBUTE_STORE", "room_states")
    service_url = os.environ["DEX_TEST_SERVICES_URL"] if worker else None
    cache_dir = Path(os.environ.get("DEX_ROOM_CACHE_DIR", ".run/cache"))
    cache_dir.mkdir(parents=True, exist_ok=True)
    # A native cache directory can only have one open owner at a time.
    with TemporaryDirectory(dir=cache_dir, prefix="room-") as instance_cache:
        async with httpx.AsyncClient(base_url=service_url or "", trust_env=False) as http:
            flow = RoomFlow(RoomServices(http) if worker else None)
            registry = Registry([flow], allow_async_handlers=True)
            cache = open_blob_cache(BlobCacheConfig(instance_cache, 64 << 20))
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            try:
                controller = RoomController(client, flow, store)
                if not worker:
                    yield controller
                    return

                pull = PullWorkerOptions(
                    max_concurrent_tasks=32, reserved_rpc_tasks=4, min_open_slots=8,
                    stop_drain_timeout=timedelta(seconds=3),
                )
                runner = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=pull))
                task = asyncio.create_task(runner.start())
                try:
                    await runner.wait_pull_registered(timeout=30)
                    yield controller
                finally:
                    await runner.close()
                    await task
            finally:
                await client.close()
                cache.close()


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex room worker")
    for command in ("register", "get", "update", "watch", "refresh-projection"):
        action = commands.add_parser(command)
        action.add_argument("hotel_code")
        action.add_argument("room_number")
        if command in ("register", "update"):
            action.add_argument("--status", type=RoomStatus, choices=list(RoomStatus), required=command == "register")
            action.add_argument("--rate-class", required=command == "register")
            action.add_argument("--notes", default="" if command == "register" else None)
            cleaned = action.add_mutually_exclusive_group()
            cleaned.add_argument("--last-cleaned", type=datetime.fromisoformat)
            if command == "update":
                cleaned.add_argument("--clear-last-cleaned", action="store_true")
                action.add_argument("--revision", type=int, required=True)
                action.add_argument("--request-id", help="Reuse for a retry of the exact same update")
    return cli


def show(state: RoomState) -> None:
    print(json.dumps(asdict(state), default=lambda value: value.isoformat()), flush=True)


async def main(args: argparse.Namespace) -> None:
    if args.command == "worker":
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(signum, stop.set)
        async with application(worker=True):
            print(f"Room worker ready (PID {os.getpid()})", flush=True)
            await stop.wait()
        return

    room = RoomId(args.hotel_code, args.room_number)
    async with application() as controller:
        match args.command:
            case "register":
                show(await controller.register(Registration(
                    room, args.status, args.rate_class, args.notes, args.last_cleaned,
                )))
            case "get":
                show(await controller.read(room))
            case "update":
                show(await controller.update(room, RoomPatch(
                    args.revision, args.status, args.rate_class, args.notes,
                    args.last_cleaned, args.clear_last_cleaned,
                ), args.request_id))
            case "watch":
                async for state in controller.watch(room):
                    show(state)
            case "refresh-projection":
                await controller.refresh_projection(room)
                print("Room state queued for projection.")


if __name__ == "__main__":
    try:
        asyncio.run(main(parser().parse_args()))
    except KeyboardInterrupt:
        sys.exit(130)
    except RevisionConflict as error:
        print(error, file=sys.stderr)
        sys.exit(3)
    except (RoomError, DexServiceError, TimeoutError, ValueError, KeyError) as error:
        print(str(error) or type(error).__name__, file=sys.stderr)
        sys.exit(1)

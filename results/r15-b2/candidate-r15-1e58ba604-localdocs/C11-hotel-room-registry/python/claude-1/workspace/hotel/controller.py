"""Minimal controller: starts the process (worker + client), triggers every user action,
reads state. No UI. Run `python -m hotel.controller --help`."""
import argparse
import asyncio
import hashlib
import json
import os
import random
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions,
    FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry, RpcLockConflictError,
    StartFlowOptions, WaitForAttributeOptions, WorkerInvocationError, WorkerOptions,
    open_blob_cache,
)

from . import flow as rf
from .flow import RoomChange, RoomDetails, RoomFlow


class RoomConflict(Exception):
    """Room exists with different details; registration refused."""


class TryAgain(Exception):
    """The change could not be applied because someone else is changing the room; try again."""


class ChangeRefused(Exception):
    """The change is invalid or stale."""


class RoomNotFound(Exception):
    pass


@dataclass(frozen=True)
class RoomView:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: str | None
    registration_number: str
    key_card: dict | None  # None until the key-card setup result is added
    version: int


def _check(details: RoomDetails) -> None:
    if rf.FLOW_ID_SEP in details.hotel_code or rf.FLOW_ID_SEP in details.room_number:
        raise ValueError(f"codes must not contain {rf.FLOW_ID_SEP!r}")
    if not details.hotel_code or not details.room_number or not details.rate_class.strip():
        raise ValueError("hotel_code, room_number and rate_class are required")
    if details.status not in rf.STATUSES:
        raise ValueError(f"status must be one of {rf.STATUSES}")


class HotelApp:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = RoomFlow()
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=server_address))
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()

    # ---- user actions -------------------------------------------------------------
    async def register_room(self, details: RoomDetails, timeout_s: float = 60) -> RoomView:
        """Returns once the room record with its registration number is saved; key-card
        setup continues in the background and is added to the room when ready."""
        _check(details)
        fid = rf.room_flow_id(details.hotel_code, details.room_number)
        # Request ID derives from the complete details: same details => same start (idempotent,
        # key cards set up once); different details => disallow-reuse rejects it.
        digest = hashlib.sha256(json.dumps(asdict(details), sort_keys=True).encode()).hexdigest()
        opts = StartFlowOptions(
            request_id=f"register-{digest}", ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW, config_override=rf.flow_config())
        try:
            await self.client.start_flow(self.flow, fid, details, opts)
        except FlowAlreadyStartedError as e:
            raise RoomConflict(f"room {details.hotel_code}/{details.room_number} already "
                               "exists with different details") from e
        await self.client.wait_for_attribute_match(
            fid, rf.VERSION, AttributeMatch.greater_than(0),
            WaitForAttributeOptions(request_timeout=timedelta(seconds=timeout_s)))
        return await self.get_room(details.hotel_code, details.room_number)

    async def change_room(self, hotel_code: str, room_number: str, change: RoomChange) -> RoomView:
        fid = rf.room_flow_id(hotel_code, room_number)
        for attempt in range(3):  # brief retries on contention, then tell the person
            try:
                res = await self.client.invoke_rpc(self.flow.change_room, fid, change)
                break
            except RpcLockConflictError:
                await asyncio.sleep(random.uniform(0.05, 0.2) * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError) as e:
                raise RoomNotFound(fid) from e
            except WorkerInvocationError as e:
                raise TryAgain(f"change failed, try again: {e.worker_error_detail}") from e
        else:
            raise TryAgain("someone else is changing this room; please try again")
        if not res.applied:
            raise ChangeRefused(res.reason)
        return await self.get_room(hotel_code, room_number)

    async def get_room(self, hotel_code: str, room_number: str) -> RoomView:
        fid = rf.room_flow_id(hotel_code, room_number)
        try:
            v = await self.client.get_attributes(fid, *rf.ALL_ATTRIBUTES)
        except FlowNotFoundError as e:
            raise RoomNotFound(fid) from e
        g = lambda a, d=None: v.get(a, d)  # noqa: E731
        cleaned = g(rf.LAST_CLEANED_AT)
        return RoomView(
            hotel_code, room_number, g(rf.ROOM_STATUS, ""), g(rf.RATE_CLASS, ""),
            g(rf.HOUSEKEEPING_NOTES, ""), cleaned.isoformat() if cleaned else None,
            g(rf.REGISTRATION_NUMBER, ""),
            {"setup_id": g(rf.KEY_CARD_SETUP_ID), "lock_id": g(rf.KEY_CARD_LOCK_ID),
             "encoder_profile": g(rf.KEY_CARD_ENCODER_PROFILE)} if g(rf.KEY_CARD_SETUP_ID) else None,
            g(rf.VERSION, 0))

    async def watch_room(self, hotel_code: str, room_number: str):
        """Front-desk screen: yields the current state, then the latest state after every
        change. Intermediate states replaced quickly may be skipped; never stays stale
        because each wait is for version > last shown, which covers changes made while
        the previous state was being rendered."""
        fid = rf.room_flow_id(hotel_code, room_number)
        shown = -1
        while True:
            try:
                await self.client.wait_for_attribute_match(
                    fid, rf.VERSION, AttributeMatch.greater_than(shown),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=55)))
            except LongPollTimeoutError:
                continue
            view = await self.get_room(hotel_code, room_number)
            if view.version > shown:
                shown = view.version
                yield view


@asynccontextmanager
async def running_app(address: str | None = None):
    app = HotelApp(address or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    await app.start()
    try:
        yield app
    finally:
        await app.stop()


async def _cli(args: argparse.Namespace) -> None:
    async with running_app(args.server) as app:
        d = RoomDetails
        if args.cmd == "register":
            print(json.dumps(asdict(await app.register_room(
                d(args.hotel, args.room, args.rate_class, args.status, args.notes))), indent=1))
            if args.wait_keys:  # keep the worker up until key cards are attached
                async for v in app.watch_room(args.hotel, args.room):
                    if v.key_card:
                        print(json.dumps(asdict(v), indent=1))
                        break
        elif args.cmd == "change":
            print(json.dumps(asdict(await app.change_room(args.hotel, args.room, RoomChange(
                status=args.status, rate_class=args.rate_class, housekeeping_notes=args.notes,
                append_note=args.append_note, mark_cleaned=args.cleaned,
                expected_version=args.expected_version))), indent=1))
        elif args.cmd == "show":
            print(json.dumps(asdict(await app.get_room(args.hotel, args.room)), indent=1))
        elif args.cmd == "watch":
            async for v in app.watch_room(args.hotel, args.room):
                print(json.dumps(asdict(v)), flush=True)
        elif args.cmd == "serve":  # just run the worker (processes background key-card setup)
            await asyncio.Event().wait()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--server", default=None, help="Dex server address (default $DEX_SERVER_ADDRESS or 127.0.0.1:8801)")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("register", "change", "show", "watch"):
        s = sub.add_parser(name)
        s.add_argument("hotel"); s.add_argument("room")
        if name == "register":
            s.add_argument("rate_class"); s.add_argument("--status", default="clean_vacant")
            s.add_argument("--notes", default=""); s.add_argument("--wait-keys", action="store_true")
        if name == "change":
            s.add_argument("--status"); s.add_argument("--rate-class"); s.add_argument("--notes")
            s.add_argument("--append-note"); s.add_argument("--cleaned", action="store_true")
            s.add_argument("--expected-version", type=int)
    sub.add_parser("serve")
    asyncio.run(_cli(p.parse_args()))


if __name__ == "__main__":
    main()

"""Minimal controller: starts the process (Worker + Client), triggers every user action, reads state.

Usage as a library:   controller = await Controller.start(); await controller.register_room(...)
Usage as a CLI:       python -m hotel_rooms.controller serve | register | change | get | watch
Environment:          DEX_SERVER_ADDRESS (default localhost:8801), DEX_TEST_SERVICES_URL
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import logging
import os
import tempfile
import uuid
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, DexServiceError, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowConfig, FlowNotFoundError, LongPollTimeoutError, PullWorkerOptions, Registry,
    RequestTimeoutError, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions, WaitForAttributeOptions,
    WorkerOptions, open_blob_cache,
)

from .flow import RoomFlow
from .model import (
    HOUSEKEEPING_NOTES, KEY_CARD_ENCODER_PROFILE, KEY_CARD_LOCK_ID, KEY_CARD_SETUP_ID,
    LAST_CLEANED_AT, RATE_CLASS, REGISTERED, REGISTRATION_NUMBER, REVISION, STATUS, STATUSES,
    STORE_NAME, ChangeOutcome, KeyCardResult, RoomChange, RoomDetails, RoomState, room_flow_id,
)


log = logging.getLogger("hotel_rooms")


def _stores() -> list[str]:
    """Attribute Stores rooms project into; HOTEL_ATTRIBUTE_STORE='' disables projection."""
    name = os.environ.get("HOTEL_ATTRIBUTE_STORE", STORE_NAME)
    return [name] if name else []


class RoomConflictError(Exception):
    """The room exists with different details; the registration is refused."""


class RoomNotFoundError(Exception):
    pass


class TryAgainError(Exception):
    """The change was NOT applied (or its outcome is unknown); the person should try again."""


class Controller:
    def __init__(self, client: AsyncClient, worker: AsyncWorker | None, worker_task, cache) -> None:
        self.client = client
        self._worker = worker
        self._worker_task = worker_task
        self._cache = cache
        self.flow = RoomFlow()
        self.stores = _stores()

    @classmethod
    async def start(cls, *, run_worker: bool = True, server_address: str | None = None) -> "Controller":
        address = server_address or os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
        cache = open_blob_cache(
            BlobCacheConfig(os.environ.get("HOTEL_BLOB_CACHE", tempfile.mkdtemp(prefix="hotel-blobs-")), 1 << 28)
        )
        self = cls.__new__(cls)
        self.flow = RoomFlow()
        registry = Registry([self.flow], allow_async_handlers=True)
        self.client = AsyncClient(registry, cache, ClientOptions(server_address=address))
        self._cache = cache
        self.stores = _stores()
        self._worker = self._worker_task = None
        if run_worker:
            self._worker = AsyncWorker(
                registry, cache,
                WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)),
            )
            self._worker_task = asyncio.create_task(self._worker.start())
            await self._worker.wait_pull_registered(timeout=30)
        return self

    async def stop(self) -> None:
        if self._worker is not None:
            await self._worker.close()
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # --- user actions ----------------------------------------------------------------
    async def register_room(
        self, hotel_code: str, room_number: str, rate_class: str, housekeeping_notes: str = "",
        *, wait: timedelta = timedelta(seconds=60),
    ) -> RoomState:
        """Manager registers a room. Returns once the record with its registration number is saved;
        key-card setup continues in the background and is added to the room when ready.
        Same details again -> the existing room (key cards are set up once).
        Different details for an existing room -> RoomConflictError.
        """
        details = RoomDetails(hotel_code, room_number, rate_class, housekeeping_notes)
        flow_id = room_flow_id(hotel_code, room_number)
        def make_options(stores: list[str]) -> StartFlowOptions:
            return (
                StartFlowOptions(
                    request_id=details.request_id(),
                    ignore_already_started=True,
                    config_override=FlowConfig(attribute_store_names=stores),
                )
                .with_attribute(REVISION, 1)
                .with_attribute(STATUS, "clean_vacant")
                .with_attribute(RATE_CLASS, rate_class)
                .with_attribute(HOUSEKEEPING_NOTES, housekeeping_notes)
                .with_attribute(REGISTERED, 0)
            )

        try:
            try:
                await self.client.start_flow(self.flow, flow_id, details, make_options(self.stores))
            except DexServiceError as error:
                # A Server without the Attribute Store configured (e.g. a bare local dev server)
                # rejects the store name. Rooms still work; only the SQL projection is missing.
                if self.stores and "unknown Attribute Store" in str(error):
                    log.warning("Attribute Store %s is not configured on the Dex Server: "
                                "room_states will NOT be populated for %s", self.stores, flow_id)
                    await self.client.start_flow(self.flow, flow_id, details, make_options([]))
                else:
                    raise
        except FlowAlreadyStartedError as error:
            raise RoomConflictError(f"room {hotel_code}/{room_number} exists with different details") from error
        try:
            await self.client.wait_for_attribute_match(
                flow_id, REGISTERED, AttributeMatch.greater_than(0),
                WaitForAttributeOptions(request_timeout=wait),
            )
        except (RequestTimeoutError, LongPollTimeoutError) as error:
            raise TryAgainError("registration number not saved yet; repeat the same request") from error
        return await self.get_room(hotel_code, room_number)

    async def change_room(
        self, hotel_code: str, room_number: str, *, expected_revision: int | None = None,
        status: str | None = None, rate_class: str | None = None, housekeeping_notes: str | None = None,
    ) -> ChangeOutcome:
        """Front desk / housekeeping change. Raises TryAgainError when it could not be applied."""
        if status is not None and status not in STATUSES:
            raise ValueError(f"status must be one of {STATUSES}")
        change = RoomChange(expected_revision, status, rate_class, housekeeping_notes)
        # One request ID per logical change: repeating a call after a lock conflict or an unknown
        # outcome applies the change at most once.
        options = RPCInvokeOptions(request_id=f"change-{uuid.uuid4().hex}")
        try:
            for attempt in range(5):
                try:
                    outcome = await self.client.invoke_rpc(
                        self.flow.change_room, room_flow_id(hotel_code, room_number), change,
                        options=options,
                    )
                    break
                except RpcLockConflictError as error:  # busy: nothing applied
                    if attempt == 4:
                        raise TryAgainError("room is busy, try again") from error
                    await asyncio.sleep(0.05 * 2**attempt)
        except TryAgainError:
            raise
        except (RequestTimeoutError, LongPollTimeoutError) as error:  # outcome unknown
            raise TryAgainError("no answer; check the room and try again") from error
        except FlowNotFoundError as error:
            raise RoomNotFoundError(f"{hotel_code}/{room_number}") from error
        except DexServiceError as error:
            if error.code.name == "UNAVAILABLE":
                raise TryAgainError("service unavailable, try again") from error
            if error.code.name == "NOT_FOUND":
                raise RoomNotFoundError(f"{hotel_code}/{room_number}") from error
            raise
        if not outcome.applied:
            raise TryAgainError(outcome.reason)
        return outcome

    # --- reading ---------------------------------------------------------------------
    async def get_room(self, hotel_code: str, room_number: str) -> RoomState:
        flow_id = room_flow_id(hotel_code, room_number)
        try:
            v = await self.client.get_attributes(
                flow_id, REVISION, STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT,
                REGISTRATION_NUMBER, KEY_CARD_SETUP_ID, KEY_CARD_LOCK_ID, KEY_CARD_ENCODER_PROFILE,
            )
        except FlowNotFoundError as error:
            raise RoomNotFoundError(f"{hotel_code}/{room_number}") from error
        setup_id = v.get(KEY_CARD_SETUP_ID)
        return RoomState(
            hotel_code=hotel_code, room_number=room_number,
            status=v.get(STATUS), rate_class=v.get(RATE_CLASS),
            housekeeping_notes=v.get(HOUSEKEEPING_NOTES) or "",
            last_cleaned_at=v.get(LAST_CLEANED_AT),
            registration_number=v.get(REGISTRATION_NUMBER),
            key_card=KeyCardResult(setup_id, v.get(KEY_CARD_LOCK_ID), v.get(KEY_CARD_ENCODER_PROFILE))
            if setup_id else None,
            revision=v.get(REVISION) or 0,
        )

    async def watch_room(
        self, hotel_code: str, room_number: str, after_revision: int = -1,
        *, timeout: timedelta = timedelta(seconds=30),
    ) -> RoomState | None:
        """Front-desk screen: returns the room as soon as its revision exceeds `after_revision`
        (None if nothing changed within `timeout`; call again). Pass the revision of the state
        you last displayed. Intermediate states may be skipped; the returned state is never older
        than the change that woke the call.
        """
        state = await self.get_room(hotel_code, room_number)
        if state.revision > after_revision:
            return state
        try:
            await self.client.wait_for_attribute_match(
                room_flow_id(hotel_code, room_number), REVISION,
                AttributeMatch.greater_than(after_revision),
                WaitForAttributeOptions(request_timeout=timeout),
            )
        except (RequestTimeoutError, LongPollTimeoutError):
            return None
        return await self.get_room(hotel_code, room_number)


def _show(obj) -> str:
    return json.dumps(dataclasses.asdict(obj) if dataclasses.is_dataclass(obj) else obj, default=str, indent=2)


async def _main() -> None:
    parser = argparse.ArgumentParser(prog="hotel_rooms.controller")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="run the Worker until interrupted")
    for name in ("register", "change", "get", "watch"):
        p = sub.add_parser(name)
        p.add_argument("hotel_code")
        p.add_argument("room_number")
        if name == "register":
            p.add_argument("rate_class")
            p.add_argument("--notes", default="")
        if name == "change":
            p.add_argument("--expected-revision", type=int)
            p.add_argument("--status", choices=STATUSES)
            p.add_argument("--rate-class")
            p.add_argument("--notes")
        if name == "watch":
            p.add_argument("--after-revision", type=int, default=-1)
    args = parser.parse_args()
    controller = await Controller.start(run_worker=args.cmd == "serve")
    try:
        if args.cmd == "serve":
            await asyncio.Event().wait()
        elif args.cmd == "register":
            print(_show(await controller.register_room(args.hotel_code, args.room_number, args.rate_class, args.notes)))
        elif args.cmd == "change":
            print(_show(await controller.change_room(
                args.hotel_code, args.room_number, expected_revision=args.expected_revision,
                status=args.status, rate_class=args.rate_class, housekeeping_notes=args.notes)))
        elif args.cmd == "get":
            print(_show(await controller.get_room(args.hotel_code, args.room_number)))
        else:
            print(_show(await controller.watch_room(args.hotel_code, args.room_number, args.after_revision)))
    finally:
        await controller.stop()


if __name__ == "__main__":
    asyncio.run(_main())

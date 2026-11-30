"""Application API over Dex: register, change, read, watch. Used by the controller."""
from __future__ import annotations

import asyncio
import logging
import os
import re
from dataclasses import asdict, dataclass
from datetime import timedelta
from typing import AsyncIterator

from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, FlowConfig, IdReusePolicy, LongPollTimeoutError, PullWorkerOptions,
    Registry, RpcLockConflictError, StartFlowOptions, WaitForAttributeOptions, WorkerOptions,
    open_blob_cache,
)

from .room_flow import (
    ALL_STATE, REGISTERED_DETAILS, REGISTRATION_NUMBER, STATUSES, VERSION, RoomChange,
    RoomChangeResult, RoomDetails, RoomFlow, room_flow_id,
)

log = logging.getLogger("hotel")
STORE_NAME = os.environ.get("ROOM_ATTRIBUTE_STORE", "room_states")  # "" or "none" disables sync
SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
ROOM_FLOW = RoomFlow()  # one instance, shared by Registry and Client


class RegistrationConflict(Exception):
    """The room exists with different details."""


class TryAgain(Exception):
    """The change was not applied; the person should reload and try again."""


@dataclass(frozen=True)
class RoomView:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: str
    registration_number: str
    key_card_setup_id: str
    key_card_lock_id: str
    key_card_encoder_profile: str
    key_card_ready: bool
    version: int


class Runtime:
    """Starts a Worker (optional) and a Client against one Dex server."""

    def __init__(self, server: str = SERVER, cache_dir: str = ".dex-blob-cache") -> None:
        self.server = server
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([ROOM_FLOW], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=server))
        self.worker: AsyncWorker | None = None
        self._task: asyncio.Task[None] | None = None
        self.rooms = RoomService(self.client)

    async def start_worker(self) -> None:
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=self.server, pull=PullWorkerOptions(max_concurrent_tasks=32)))
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        if self.worker:
            await self.worker.close()
            await self._task  # type: ignore[misc]
        await self.client.close()
        self.cache.close()


class RoomService:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    # --- register -------------------------------------------------------
    async def register_room(self, details: RoomDetails, wait: timedelta = timedelta(seconds=60)) -> RoomView:
        """Returns once the room record with its registration number is saved (not after key cards)."""
        if not re.fullmatch(r"[A-Za-z0-9_]+", details.hotel_code):
            raise ValueError("hotel_code must be letters, digits or underscore")
        if not details.room_number or "/" in details.room_number:
            raise ValueError("room_number is required and must not contain '/'")
        if details.status not in STATUSES:
            raise ValueError(f"status must be one of {STATUSES}")
        if not details.rate_class.strip():
            raise ValueError("rate_class is required")
        fid = room_flow_id(details.hotel_code, details.room_number)
        try:
            await self._start(fid, details, with_store=bool(STORE_NAME) and STORE_NAME != "none")
        except FlowAlreadyStartedError:
            existing = (await self.client.get_attributes(fid, REGISTERED_DETAILS)).get(REGISTERED_DETAILS)
            if existing != details:
                raise RegistrationConflict(f"room {fid} already registered with different details") from None
        await self.client.wait_for_attribute_match(
            fid, REGISTRATION_NUMBER, AttributeMatch.not_equal_to(""),
            WaitForAttributeOptions(request_timeout=wait))
        return await self.get_room(details.hotel_code, details.room_number)

    async def _start(self, fid: str, details: RoomDetails, with_store: bool) -> None:
        opts = StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW)  # random request id: a different start is a conflict
        if with_store:
            opts = StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                                    config_override=FlowConfig(attribute_store_names=[STORE_NAME]))
        from .room_flow import HOUSEKEEPING_NOTES, RATE_CLASS, STATUS
        opts = (opts.with_attribute(REGISTERED_DETAILS, details).with_attribute(STATUS, details.status)
                .with_attribute(RATE_CLASS, details.rate_class)
                .with_attribute(HOUSEKEEPING_NOTES, details.housekeeping_notes)
                .with_attribute(VERSION, 0))
        try:
            await self.client.start_flow(ROOM_FLOW, fid, details, opts)
        except FlowAlreadyStartedError:
            raise
        except DexServiceError as e:
            if with_store and "store" in str(e).lower():
                log.warning("Attribute Store %r not configured on this Dex server; room_states sync is OFF: %s",
                            STORE_NAME, e)
                await self._start(fid, details, with_store=False)
            else:
                raise

    # --- read -----------------------------------------------------------
    async def get_room(self, hotel_code: str, room_number: str) -> RoomView:
        fid = room_flow_id(hotel_code, room_number)
        v = await self.client.get_attributes(fid, *ALL_STATE)
        g = lambda a, d="": v.get(a, d)  # noqa: E731
        from . import room_flow as f
        return RoomView(hotel_code, room_number, g(f.STATUS), g(f.RATE_CLASS), g(f.HOUSEKEEPING_NOTES),
                        g(f.LAST_CLEANED_AT), g(f.REGISTRATION_NUMBER), g(f.KEY_CARD_SETUP_ID),
                        g(f.KEY_CARD_LOCK_ID), g(f.KEY_CARD_ENCODER_PROFILE),
                        bool(g(f.KEY_CARD_SETUP_ID)), g(f.VERSION, 0))

    # --- change ---------------------------------------------------------
    async def change_room(self, hotel_code: str, room_number: str, change: RoomChange) -> RoomChangeResult:
        """Applied -> result.applied. Anything else raises TryAgain (nothing was changed)."""
        fid = room_flow_id(hotel_code, room_number)
        try:
            res = await self.client.invoke_rpc(ROOM_FLOW.change_room, fid, change)
        except RpcLockConflictError:
            raise TryAgain("room is being changed by someone else; try again") from None
        output = res.output if hasattr(res, "output") else res
        if not output.applied:
            raise TryAgain(output.reason)
        return output

    # --- watch ----------------------------------------------------------
    async def watch_room(self, hotel_code: str, room_number: str, seen_version: int = -1) -> AsyncIterator[RoomView]:
        """Yields the current state, then a fresh state whenever the version moves past the last seen.
        Intermediate versions may be skipped; the latest is never missed (the wait matches
        'version > seen' against committed state, so a change between read and wait is caught)."""
        fid = room_flow_id(hotel_code, room_number)
        while True:
            view = await self.get_room(hotel_code, room_number)
            if view.version > seen_version:
                seen_version = view.version
                yield view
            while True:
                try:
                    await self.client.wait_for_attribute_match(
                        fid, VERSION, AttributeMatch.greater_than(seen_version),
                        WaitForAttributeOptions(request_timeout=timedelta(seconds=30)))
                    break
                except (LongPollTimeoutError, TimeoutError):
                    continue

"""Application boundary: Worker, Client, and the user actions."""
import asyncio
import hashlib
import json
import re
from collections.abc import AsyncIterator
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowConfig, FlowNotFoundError, IdReusePolicy, LongPollTimeoutError, PullWorkerOptions,
    Registry, RequestTimeoutError, RpcLockConflictError, StartFlowOptions, WaitForAttributeOptions,
    WorkerOptions, open_blob_cache, AttributeMatch,
)

import room_flow as rf
from room_flow import RoomChange, RoomDetails, RoomFlow

_CODE = re.compile(r"^[A-Za-z0-9_.-]+$")  # no '~' (row key separator) and no '/'


class RoomConflictError(Exception):
    """The room exists with different details."""


class RoomNotFoundError(Exception):
    pass


class TryAgainError(Exception):
    """The change was not applied; the person should refresh and try again."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class RoomView:
    room_id: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned: datetime | None
    key_card_status: str
    key_card_ref: str
    version: int


class HotelRooms:
    def __init__(self, server_address: str = "localhost:8801", blob_dir: str = ".dex-blob-cache"):
        self._flow = RoomFlow()
        self._registry = Registry([self._flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(blob_dir, 1 << 28))
        self._worker = AsyncWorker(
            self._registry, self._cache,
            WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
        )
        self._client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task:
            await self._worker_task
        await self._client.close()
        self._cache.close()

    # --- manager: register a room -------------------------------------------------
    async def register_room(self, details: RoomDetails) -> str:
        """Returns once the room record is saved (key cards follow asynchronously)."""
        for code in (details.hotel_code, details.room_number):
            if not _CODE.match(code):
                raise ValueError(f"invalid hotel code or room number: {code!r}")
        if details.status not in rf.STATUSES or not details.rate_class:
            raise ValueError("invalid status or rate class")
        room_id = rf.room_flow_id(details.hotel_code, details.room_number)
        digest = hashlib.sha256(json.dumps(asdict(details), sort_keys=True).encode()).hexdigest()
        options = (
            StartFlowOptions(
                request_id=f"register-{digest}",  # identical details -> same request
                ignore_already_started=True,       # identical retry returns the existing run
                id_reuse_policy=IdReusePolicy.DISALLOW,
                config_override=FlowConfig(attribute_store_names=[rf.ATTRIBUTE_STORE]),
            )
            .with_attribute(rf.STATUS, details.status)
            .with_attribute(rf.RATE_CLASS, details.rate_class)
            .with_attribute(rf.HOUSEKEEPING_NOTES, details.housekeeping_notes)
            .with_attribute(rf.KEY_CARD_STATUS, "pending")
            .with_attribute(rf.VERSION, 1)
        )
        try:
            await self._client.start_flow(self._flow, room_id, details, options)
        except FlowAlreadyStartedError as error:
            raise RoomConflictError(room_id) from error
        return room_id

    # --- front desk / housekeeping: change a room --------------------------------
    async def change_room(self, room_id: str, change: RoomChange) -> int:
        """Returns the new version, or raises TryAgainError. Never loses a change silently."""
        delay = 0.05
        for attempt in range(5):
            try:
                result = await self._client.invoke_rpc(self._flow.change_room, room_id, change)
            except RpcLockConflictError:  # someone else is changing the room right now
                if attempt == 4:
                    raise TryAgainError("room is busy") from None
                await asyncio.sleep(delay)
                delay *= 2
                continue
            except FlowNotFoundError:
                raise RoomNotFoundError(room_id) from None
            if result.applied:
                return result.version
            if result.reason == "stale":
                raise TryAgainError("room changed since you loaded it")
            raise ValueError(result.reason)
        raise AssertionError("unreachable")

    # --- reads ---------------------------------------------------------------------
    async def get_room(self, room_id: str) -> RoomView:
        try:
            v = await self._client.get_attributes(
                room_id, rf.STATUS, rf.RATE_CLASS, rf.HOUSEKEEPING_NOTES, rf.LAST_CLEANED,
                rf.KEY_CARD_STATUS, rf.KEY_CARD_REF, rf.VERSION,
            )
        except FlowNotFoundError:
            raise RoomNotFoundError(room_id) from None
        return RoomView(
            room_id, v.get(rf.STATUS, ""), v.get(rf.RATE_CLASS, ""), v.get(rf.HOUSEKEEPING_NOTES, ""),
            v.get(rf.LAST_CLEANED), v.get(rf.KEY_CARD_STATUS, ""), v.get(rf.KEY_CARD_REF, ""),
            v.get(rf.VERSION, 0),
        )

    async def watch_room(self, room_id: str) -> AsyncIterator[RoomView]:
        """Front-desk screen: yields the current state, then a newer state after every change.

        Intermediate states may be skipped, but the next yield is always newer than the last."""
        view = await self.get_room(room_id)
        while True:
            yield view
            while True:
                try:
                    await self._client.wait_for_attribute_match(
                        room_id, rf.VERSION, AttributeMatch.greater_than(view.version),
                        WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                    )
                    break
                except (LongPollTimeoutError, RequestTimeoutError):
                    continue  # no change yet; keep waiting
            view = await self.get_room(room_id)

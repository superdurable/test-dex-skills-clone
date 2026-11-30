"""Application boundary: one object that registers rooms, changes them, reads and watches them."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import AsyncIterator
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowConfig,
    FlowNotFoundError,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    WaitForAttributeOptions,
    WaitForStepCompletionOptions,
    WorkerOptions,
    open_blob_cache,
)
from dex import AttributeMatch

from .flow import (
    ATTRIBUTE_STORE_NAME,
    HOUSEKEEPING_NOTES,
    KEY_CARD_REFERENCE,
    KEY_CARD_STATUS,
    LAST_CLEANED_AT,
    RATE_CLASS,
    REVISION,
    STATUS,
    ChangeOutcome,
    ChangeResult,
    RoomChange,
    RoomDetails,
    RoomFlow,
    RoomStatus,
)

_HOTEL_CODE = re.compile(r"^[A-Za-z0-9]+$")  # no "-": it separates the parts of the Flow ID
_ROOM_NUMBER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")


class RoomRegistrationConflict(Exception):
    """The room exists with different details; registration is refused."""


class InvalidRoom(ValueError):
    pass


@dataclass(frozen=True)
class RoomView:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: datetime | None
    key_card_status: str
    key_card_reference: str
    revision: int


def room_flow_id(hotel_code: str, room_number: str) -> str:
    if not _HOTEL_CODE.match(hotel_code):
        raise InvalidRoom("hotel code must be letters and digits only")
    if not _ROOM_NUMBER.match(room_number):
        raise InvalidRoom("room number must be letters, digits, '_' or '-'")
    # Matches the row key template "room-{hotel_code}-{room_number}" of the SQL store.
    return f"room-{hotel_code}-{room_number}"


def _registration_request_id(details: RoomDetails) -> str:
    canonical = json.dumps(asdict(details), sort_keys=True, separators=(",", ":"))
    return "register-room-" + hashlib.sha256(canonical.encode()).hexdigest()


class RoomService:
    def __init__(self, server_address: str) -> None:
        self._server_address = server_address
        self._flow = RoomFlow()
        self._registry = Registry([self._flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self._worker = AsyncWorker(
            self._registry,
            self._cache,
            WorkerOptions(
                server_address=server_address,
                pull=PullWorkerOptions(max_concurrent_tasks=16),
            ),
        )
        self._client = AsyncClient(
            self._registry, self._cache, ClientOptions(server_address=server_address)
        )
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self._client.close()
        self._cache.close()

    # -- Manager: register ------------------------------------------------------------------
    async def register_room(self, details: RoomDetails) -> RoomView:
        """Returns once the room record is saved; key-card setup continues in the background.

        Same details again returns the existing room (the start is deduplicated by a request ID
        derived from the details, so key cards are set up once). Different details are refused.
        """
        flow_id = room_flow_id(details.hotel_code, details.room_number)
        if not details.rate_class.strip():
            raise InvalidRoom("rate class is required")
        options = StartFlowOptions(
            request_id=_registration_request_id(details),
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(attribute_store_names=[ATTRIBUTE_STORE_NAME]),
        )
        try:
            await self._client.start_flow(self._flow, flow_id, details, options)
        except FlowAlreadyStartedError as error:
            raise RoomRegistrationConflict(flow_id) from error
        await self._client.wait_for_step_completion(
            flow_id,
            StepExecutionId("RegisterRoom"),
            WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30)),
        )
        return await self.get_room(details.hotel_code, details.room_number)

    # -- Front desk and housekeeping: change -------------------------------------------------
    async def change_room(
        self, hotel_code: str, room_number: str, change: RoomChange
    ) -> ChangeResult:
        """Applies the change atomically, or says to try again. Never drops a change silently."""
        flow_id = room_flow_id(hotel_code, room_number)
        for attempt in range(4):
            try:
                return await self._client.invoke_rpc(self._flow.change_room, flow_id, change)
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * (attempt + 1))  # operational backoff, not business time
        return ChangeResult(ChangeOutcome.STALE_TRY_AGAIN, 0, "room is busy, try again")

    # -- Reads ------------------------------------------------------------------------------
    async def get_room(self, hotel_code: str, room_number: str) -> RoomView:
        flow_id = room_flow_id(hotel_code, room_number)
        values = await self._client.get_attributes(
            flow_id,
            STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT,
            KEY_CARD_STATUS, KEY_CARD_REFERENCE, REVISION,
        )
        return RoomView(
            hotel_code=hotel_code,
            room_number=room_number,
            status=values.get(STATUS, ""),
            rate_class=values.get(RATE_CLASS, ""),
            housekeeping_notes=values.get(HOUSEKEEPING_NOTES, ""),
            last_cleaned_at=values.get(LAST_CLEANED_AT),
            key_card_status=values.get(KEY_CARD_STATUS, ""),
            key_card_reference=values.get(KEY_CARD_REFERENCE, ""),
            revision=values.get(REVISION, 0),
        )

    async def watch_room(self, hotel_code: str, room_number: str) -> AsyncIterator[RoomView]:
        """Front-desk screen feed: yields the current state, then every newer state.

        Intermediate states may be skipped (the revision wait coalesces), but the feed never
        settles on an old state: it only waits while the room's revision equals the last one
        shown, and a change that lands between read and wait makes the wait return at once.
        """
        flow_id = room_flow_id(hotel_code, room_number)
        shown = 0
        while True:
            view = await self.get_room(hotel_code, room_number)
            if view.revision > shown:
                shown = view.revision
                yield view
            try:
                await self._client.wait_for_attribute_match(
                    flow_id,
                    REVISION,
                    AttributeMatch.greater_than(shown),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                )
            except (LongPollTimeoutError, RequestTimeoutError):
                continue  # still the same state; wait again
            except FlowNotFoundError:
                return


__all__ = [
    "InvalidRoom",
    "RoomRegistrationConflict",
    "RoomService",
    "RoomStatus",
    "RoomView",
    "room_flow_id",
]

"""Durable room registration, setup, and updates."""

import asyncio
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import StrEnum

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    StepRef,
    Timer,
    Wait,
    dead_end,
    go_to,
    rpc,
)


class RoomStatus(StrEnum):
    CLEAN_AND_VACANT = "clean_and_vacant"
    OCCUPIED = "occupied"
    NEEDS_CLEANING = "needs_cleaning"
    OUT_OF_ORDER = "out_of_order"


@dataclass(frozen=True)
class Registration:
    hotel_code: str
    room_number: str
    status: RoomStatus
    rate_class: str
    housekeeping_notes: str = ""
    last_cleaned_at: datetime | None = None


@dataclass(frozen=True)
class KeyCards:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class Room:
    hotel_code: str
    room_number: str
    status: RoomStatus
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: datetime | None
    registration_number: str
    revision: int
    key_cards: KeyCards | None = None


@dataclass(frozen=True)
class RoomEdit:
    expected_revision: int
    status: RoomStatus | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None
    last_cleaned_at: datetime | None = None
    clear_last_cleaned: bool = False


@dataclass(frozen=True)
class EditResult:
    room: Room | None
    conflict: str | None = None


REGISTRATION = Attribute("registration_request", Registration)
ROOM = Attribute("room", Room, sync_to_attribute_store=True, writes_require_lock=True)
REVISION = Attribute("room_revision", int, writes_require_lock=ROOM)
RETRY = RetryPolicy(maximum_attempts=5, maximum_interval=timedelta(seconds=30))


def save_room(context: Context, room: Room) -> None:
    ROOM.set(context, room)
    REVISION.set(context, room.revision)


async def request_provider(
    http: httpx.AsyncClient | None,
    path: str,
    operation: str,
    flow_id: str,
    room: Registration,
    timeout: int,
) -> dict[str, str]:
    if http is None:
        raise RuntimeError("Provider HTTP client is required on the Worker")
    async with asyncio.timeout(timeout):
        response = await http.post(
            path,
            json={
                "reference": f"{operation}:{flow_id}",
                "hotel_code": room.hotel_code,
                "room_number": room.room_number,
            },
        )
        response.raise_for_status()
        return response.json()


# dex:group group-id:registration group-label:"Room registration"
# dex:explanation text:"Ask the PMS for the room's registration number."
class RegisterRoom(Step[Registration]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RETRY,
        ).on_execute_failure_proceed_to(StepRef("RetrySetup"))

    async def execute(self, context: AsyncContext, input: Registration) -> StepDecision:
        result = await request_provider(
            self.http, "/pms/registration-numbers", "pms", context.flow_id, input, 15
        )
        return go_to(
            SaveRegistration,
            Room(
                hotel_code=input.hotel_code,
                room_number=input.room_number,
                status=input.status,
                rate_class=input.rate_class,
                housekeeping_notes=input.housekeeping_notes,
                last_cleaned_at=input.last_cleaned_at,
                registration_number=result["registration_number"],
                revision=1,
            ),
        )


# dex:group group-id:registration group-label:"Room registration"
# dex:explanation text:"Commit the initial room and schedule key-card setup."
class SaveRegistration(Step[Room]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM.lock(),))

    def execute(self, context: Context, input: Room) -> StepDecision:
        registration = REGISTRATION.get(context)
        if registration is None:
            raise RuntimeError("Registration request is missing")
        save_room(context, input)
        return go_to(SetupKeyCards, registration)


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Set up the key-card system while the front desk can continue editing the room."
class SetupKeyCards(Step[Registration]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=9),
            heartbeat_timeout=timedelta(minutes=9),
            execute_retry=RETRY,
        ).on_execute_failure_proceed_to(StepRef("RetrySetup"))

    async def execute(self, context: AsyncContext, input: Registration) -> StepDecision:
        result = await request_provider(
            self.http, "/key-cards/room-setups", "key-cards", context.flow_id, input, 500
        )
        return go_to(
            RecordKeyCards,
            KeyCards(result["setup_id"], result["lock_id"], result["encoder_profile"]),
        )


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Attach the key-card result to the current committed room."
class RecordKeyCards(Step[KeyCards]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM.lock(),))

    def execute(self, context: Context, input: KeyCards) -> StepDecision:
        room = ROOM.get(context)
        if room is None:
            raise RuntimeError("Room must be registered before recording key cards")
        if room.key_cards != input:
            save_room(context, replace(room, key_cards=input, revision=room.revision + 1))
        return dead_end()


# dex:group group-id:recovery group-label:"Provider recovery"
# dex:explanation text:"Wait before retrying the provider operation the room still needs."
class RetrySetup(Step[Registration]):
    def wait_for(self, context: Context, input: Registration) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Registration) -> StepDecision:
        if ROOM.get(context) is None:
            return go_to(RegisterRoom, input)
        return go_to(SetupKeyCards, input)


class RoomFlow(Flow[Registration]):
    def __init__(self, http: httpx.AsyncClient | None = None):
        self.register_room = RegisterRoom(http)
        self.save_registration = SaveRegistration()
        self.setup_key_cards = SetupKeyCards(http)
        self.record_key_cards = RecordKeyCards()
        self.retry_setup = RetrySetup()

    def get_steps(self) -> StepList[Registration]:
        return StepList.start_step(self.register_room).other_steps(
            self.save_registration, self.setup_key_cards, self.record_key_cards,
            self.retry_setup,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REGISTRATION, ROOM, REVISION)

    @rpc(lock_attributes=(ROOM.lock(),), lock_wait=timedelta(seconds=2))
    def edit_room(self, context: Context, input: RoomEdit) -> RPCResult[EditResult]:
        room = ROOM.get(context)
        if room is None:
            return RPCResult(EditResult(None, "Registration is pending. Try again."))
        if room.revision != input.expected_revision:
            return RPCResult(EditResult(room, "Room changed. Refresh and try again."))
        if input.rate_class is not None and not input.rate_class.strip():
            raise ValueError("Rate class must be nonempty")
        if input.last_cleaned_at is not None:
            if input.last_cleaned_at.utcoffset() is None or input.clear_last_cleaned:
                raise ValueError("Provide one timezone-aware cleaning time or clear it")

        changes = {
            key: value
            for key, value in (
                ("status", input.status),
                ("rate_class", input.rate_class),
                ("housekeeping_notes", input.housekeeping_notes),
                ("last_cleaned_at", input.last_cleaned_at),
            )
            if value is not None
        }
        if input.clear_last_cleaned:
            changes["last_cleaned_at"] = None
        updated = replace(room, **changes)
        if updated != room:
            updated = replace(updated, revision=room.revision + 1)
            save_room(context, updated)
        return RPCResult(EditResult(updated))

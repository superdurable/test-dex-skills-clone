import asyncio
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Protocol, TypeVar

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
    Timer,
    Wait,
    dead_end,
    go_to,
    rpc,
)

from room_models import (
    KeyCardSetup,
    PatchResult,
    Registration,
    RoomId,
    RoomPatch,
    RoomState,
    RoomStatus,
    validate_text,
)


ORIGINAL = Attribute("original_registration", Registration)
HOTEL = Attribute("hotel_code", str, sync_to_attribute_store=True)
NUMBER = Attribute("room_number", str, sync_to_attribute_store=True)
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE = Attribute("rate_class", str, sync_to_attribute_store=True)
NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
CLEANED = Attribute("last_cleaned_at", datetime, sync_to_attribute_store=True)
PMS_NUMBER = Attribute("registration_number", str, sync_to_attribute_store=True)
KEY_CARDS = Attribute("key_card_setup", KeyCardSetup, sync_to_attribute_store=True)
REVISION = Attribute("revision", int, sync_to_attribute_store=True)
ROOM_ATTRIBUTES = (HOTEL, NUMBER, STATUS, RATE, NOTES, CLEANED, PMS_NUMBER, KEY_CARDS, REVISION)


Value = TypeVar("Value")


class AttributeReader(Protocol):
    def __call__(self, attribute: Attribute[Value], /) -> Value | None: ...


def read_room(get: AttributeReader) -> RoomState | None:
    revision = get(REVISION)
    if not revision:
        return None
    hotel_code, room_number = get(HOTEL), get(NUMBER)
    status, rate_class = get(STATUS), get(RATE)
    notes, registration_number = get(NOTES), get(PMS_NUMBER)
    assert hotel_code is not None and room_number is not None
    assert status is not None and rate_class is not None
    assert notes is not None and registration_number is not None
    return RoomState(
        hotel_code=hotel_code,
        room_number=room_number,
        status=RoomStatus(status),
        rate_class=rate_class,
        housekeeping_notes=notes,
        last_cleaned_at=get(CLEANED),
        registration_number=registration_number,
        key_card_setup=get(KEY_CARDS),
        revision=revision,
    )


def save_room(context: Context, state: RoomState) -> None:
    HOTEL.set(context, state.hotel_code)
    NUMBER.set(context, state.room_number)
    STATUS.set(context, state.status.value)
    RATE.set(context, state.rate_class)
    NOTES.set(context, state.housekeeping_notes)
    CLEANED.set(context, state.last_cleaned_at)
    PMS_NUMBER.set(context, state.registration_number)
    KEY_CARDS.set(context, state.key_card_setup)
    REVISION.set(context, state.revision)


class RoomServices:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def post(self, path: str, room: RoomId, effect: str, seconds: int) -> dict[str, str]:
        async with asyncio.timeout(seconds):
            response = await self.http.post(
                path,
                json={
                    "reference": f"{room.flow_id}:{effect}",
                    "hotel_code": room.hotel_code,
                    "room_number": room.room_number,
                },
                timeout=seconds,
            )
        response.raise_for_status()
        return response.json()


@dataclass(frozen=True)
class RegisteredRoom:
    request: Registration
    registration_number: str


PROVIDER_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2,
    maximum_interval=timedelta(seconds=30),
    total_duration=timedelta(hours=1),
)


# dex:group group-id:registration group-label:"Registration"
# dex:explanation text:"Get the room's permanent registration number from property management."
class GetRegistrationNumber(Step[Registration]):
    def __init__(self, services: RoomServices | None):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=PROVIDER_RETRY,
        ).on_execute_failure_proceed_to(RetryRegistration)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Registration
    ) -> StepDecision:
        assert self.services is not None
        reply = await self.services.post("/pms/registration-numbers", input.room, "pms", 15)
        number = reply["registration_number"]
        validate_text(number, "registration number", 256)
        return go_to(SaveRegistration, RegisteredRoom(input, number))


# dex:group group-id:registration group-label:"Registration"
# dex:explanation text:"Commit the first room revision and schedule key-card setup."
class SaveRegistration(Step[RegisteredRoom]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: RegisteredRoom) -> StepDecision:
        request = input.request
        save_room(context, RoomState(
            request.room.hotel_code, request.room.room_number, request.status,
            request.rate_class, request.housekeeping_notes, request.last_cleaned_at,
            input.registration_number, None, 1,
        ))
        return go_to(SetupKeyCards, request.room)


# dex:group group-id:registration group-label:"Registration"
# dex:explanation text:"Wait before resuming the registration number request."
class RetryRegistration(Step[Registration]):
    def wait_for(self, context: Context, input: Registration) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Registration) -> StepDecision:
        return go_to(GetRegistrationNumber, input)


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Set up the room's lock and encoder with the key-card provider."
class SetupKeyCards(Step[RoomId]):
    def __init__(self, services: RoomServices | None):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=9),
            heartbeat_timeout=timedelta(minutes=9),
            execute_retry=PROVIDER_RETRY,
        ).on_execute_failure_proceed_to(RetryKeyCards)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomId
    ) -> StepDecision:
        assert self.services is not None
        reply = await self.services.post("/key-cards/room-setups", input, "key-cards", 510)
        fields = ("setup_id", "lock_id", "encoder_profile")
        for field in fields:
            validate_text(reply[field], field, 256)
        return go_to(SaveKeyCards, KeyCardSetup(*(reply[field] for field in fields)))


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Merge the key-card result into the latest committed room revision."
class SaveKeyCards(Step[KeyCardSetup]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: KeyCardSetup) -> StepDecision:
        state = read_room(lambda attribute: attribute.get(context))
        assert state is not None
        if state.key_card_setup != input:
            save_room(context, replace(state, key_card_setup=input, revision=state.revision + 1))
        return dead_end()


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Wait before resuming key-card setup with the same provider reference."
class RetryKeyCards(Step[RoomId]):
    def wait_for(self, context: Context, input: RoomId) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: RoomId) -> StepDecision:
        return go_to(SetupKeyCards, input)


class RoomFlow(Flow[Registration]):
    def __init__(self, services: RoomServices | None = None):
        self.get_registration_number = GetRegistrationNumber(services)
        self.save_registration = SaveRegistration()
        self.retry_registration = RetryRegistration()
        self.setup_key_cards = SetupKeyCards(services)
        self.save_key_cards = SaveKeyCards()
        self.retry_key_cards = RetryKeyCards()

    def get_steps(self) -> StepList[Registration]:
        return StepList.start_step(self.get_registration_number).other_steps(
            self.save_registration, self.retry_registration, self.setup_key_cards,
            self.save_key_cards, self.retry_key_cards,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORIGINAL, *ROOM_ATTRIBUTES)

    @rpc(lock_attributes=(REVISION.lock(),))
    def update_room(self, context: Context, input: RoomPatch) -> RPCResult[PatchResult]:
        state = read_room(lambda attribute: attribute.get(context))
        if state is None or state.revision != input.expected_revision:
            return RPCResult(PatchResult(False, state))

        cleaned = input.last_cleaned_at if input.last_cleaned_at is not None else state.last_cleaned_at
        updated = replace(
            state,
            status=input.status if input.status is not None else state.status,
            rate_class=input.rate_class if input.rate_class is not None else state.rate_class,
            housekeeping_notes=(
                input.housekeeping_notes if input.housekeeping_notes is not None else state.housekeeping_notes
            ),
            last_cleaned_at=None if input.clear_last_cleaned else cleaned,
        )
        if updated != state:
            updated = replace(updated, revision=state.revision + 1)
            save_room(context, updated)
        return RPCResult(PatchResult(True, updated))

    @rpc(lock_attributes=(REVISION.lock(),))
    def refresh_projection(self, context: Context) -> RPCResult[bool]:
        state = read_room(lambda attribute: attribute.get(context))
        if state is not None:
            save_room(context, state)
        return RPCResult(state is not None)

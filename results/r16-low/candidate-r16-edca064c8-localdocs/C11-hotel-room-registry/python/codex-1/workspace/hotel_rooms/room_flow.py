"""The durable room record and its provider setup Steps."""

import logging
from dataclasses import asdict, replace
from datetime import timedelta

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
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

from hotel_rooms.models import (
    EditResult,
    KeyCards,
    RegisteredRoom,
    RoomEdit,
    RoomIdentity,
    RoomRegistration,
    RoomState,
    require_text,
)

LOG = logging.getLogger(__name__)


ORIGINAL_REGISTRATION = Attribute("original_registration", RoomRegistration)
ROOM_STATE = Attribute("room_state", RoomState, sync_to_attribute_store=True, plaintext=True)
REVISION = Attribute("revision", int, plaintext=True)
ROOM_LOCK = ROOM_STATE.lock()


def save_snapshot(context: Context | AsyncContext, room: RoomState) -> None:
    ROOM_STATE.set(context, room)
    REVISION.set(context, room.revision)


async def post_for_room(
    client: httpx.AsyncClient, path: str, effect: str, room: RoomIdentity, seconds: int
) -> dict[str, object]:
    response = await client.post(
        path,
        json={
            "reference": f"{room.flow_id}-{effect}",
            "hotel_code": room.hotel_code,
            "room_number": room.room_number,
        },
        timeout=httpx.Timeout(seconds, connect=5),
    )
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict):
        raise ValueError(f"{effect} response must be a JSON object")
    return payload


def response_text(payload: dict[str, object], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str):
        raise ValueError(f"provider response must include {field} as text")
    require_text(value, field)
    return value


# dex:group group-id:register group-label:"Register room"
# dex:explanation text:"Request a PMS registration number using the room's stable reference."
class RequestRegistrationNumber(Step[RoomRegistration]):
    def __init__(self, provider: httpx.AsyncClient | None):
        self.provider = provider

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=25))

    async def execute(self, context: AsyncContext, input: RoomRegistration) -> StepDecision:
        if self.provider is None:
            raise RuntimeError("the room Worker requires a provider HTTP client")
        payload = await post_for_room(
            self.provider, "/pms/registration-numbers", "registration", input, 15
        )
        number = response_text(payload, "registration_number")
        return go_to(SaveRegisteredRoom, RegisteredRoom(input, number))


# dex:group group-id:register group-label:"Register room"
# dex:explanation text:"Commit the room with its registration number and queue key-card setup."
class SaveRegisteredRoom(Step[RegisteredRoom]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM_LOCK,))

    def execute(self, context: Context, input: RegisteredRoom) -> StepDecision:
        room = RoomState(**asdict(input.registration), registration_number=input.registration_number)
        save_snapshot(context, room)
        return go_to(SetupKeyCards, RoomIdentity(room.hotel_code, room.room_number))


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Wait for the key-card provider using a stable setup reference."
class SetupKeyCards(Step[RoomIdentity]):
    def __init__(self, provider: httpx.AsyncClient | None):
        self.provider = provider

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=9),
            heartbeat_timeout=timedelta(minutes=9),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(RetryKeyCards)

    async def execute(self, context: AsyncContext, input: RoomIdentity) -> StepDecision:
        if self.provider is None:
            raise RuntimeError("the room Worker requires a provider HTTP client")
        result = await post_for_room(
            self.provider, "/key-cards/room-setups", "key-cards", input, 500
        )
        cards = KeyCards(
            setup_id=response_text(result, "setup_id"),
            lock_id=response_text(result, "lock_id"),
            encoder_profile=response_text(result, "encoder_profile"),
        )
        return go_to(SaveKeyCards, cards)


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Merge key-card details into the current room without replacing staff edits."
class SaveKeyCards(Step[KeyCards]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM_LOCK,))

    def execute(self, context: Context, input: KeyCards) -> StepDecision:
        room = ROOM_STATE.get(context)
        if room is None:
            raise RuntimeError("key-card setup requires a registered room")
        if room.key_cards != input:
            save_snapshot(context, replace(room, key_cards=input, revision=room.revision + 1))
        return dead_end()


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Wait before retrying unavailable key-card setup while the room remains active."
class RetryKeyCards(Step[RoomIdentity]):
    def wait_for(self, context: Context, input: RoomIdentity) -> Wait:
        LOG.warning("Key-card setup will retry for %s", input.flow_id)
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: RoomIdentity) -> StepDecision:
        return go_to(SetupKeyCards, input)


class HotelRoomFlow(Flow[RoomRegistration]):
    def __init__(self, provider: httpx.AsyncClient | None = None):
        self.request_number = RequestRegistrationNumber(provider)
        self.save_room = SaveRegisteredRoom()
        self.setup_key_cards = SetupKeyCards(provider)
        self.save_key_cards = SaveKeyCards()
        self.retry_key_cards = RetryKeyCards()

    def get_steps(self) -> StepList[RoomRegistration]:
        return StepList.start_step(self.request_number).other_steps(
            self.save_room, self.setup_key_cards, self.save_key_cards, self.retry_key_cards
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORIGINAL_REGISTRATION, ROOM_STATE, REVISION)

    @rpc(lock_attributes=(ROOM_LOCK,))
    def edit_room(self, context: Context, input: RoomEdit) -> RPCResult[EditResult]:
        room = ROOM_STATE.get(context)
        if room is None:
            return RPCResult(EditResult(None, "Registration is still pending. Try again."))
        if room.revision != input.expected_revision:
            return RPCResult(EditResult(room, "Room has changed. Reload it and try again."))
        updated = input.apply(room)
        if updated != room:
            updated = replace(updated, revision=room.revision + 1)
            save_snapshot(context, updated)
        return RPCResult(EditResult(updated))

    @rpc(lock_attributes=(ROOM_LOCK,))
    def sync_room(self, context: Context) -> RPCResult[RoomState | None]:
        room = ROOM_STATE.get(context)
        if room is not None:
            ROOM_STATE.set(context, room)
        return RPCResult(room)

from dataclasses import replace
from datetime import timedelta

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


from room_model import (
    IssuedRegistration,
    KeyCardSetup,
    Registration,
    RoomDetails,
    RoomIdentity,
    RoomState,
    RoomUpdate,
    UpdateReply,
    validate_text,
)


ORIGINAL_REGISTRATION = Attribute("original_registration", Registration)
ROOM_STATE = Attribute("room_state", RoomState, sync_to_attribute_store=True, plaintext=True)
REVISION = Attribute("revision", int, plaintext=True)


def save_room(context: Context, room: RoomState) -> None:
    ROOM_STATE.set(context, room)
    REVISION.set(context, room.revision)


class HotelServices:
    def __init__(self, client: httpx.AsyncClient):
        self.client = client

    async def _request(self, path: str, room: RoomIdentity, operation: str, timeout: int) -> dict:
        response = await self.client.post(
            path,
            json={
                "hotel_code": room.hotel_code,
                "room_number": room.room_number,
                "reference": f"{operation}-{room.flow_id}",
            },
            timeout=httpx.Timeout(timeout, connect=5),
        )
        response.raise_for_status()
        return response.json()

    async def registration_number(self, room: RoomIdentity) -> str:
        response = await self._request("/pms/registration-numbers", room, "pms", 20)
        number = response["registration_number"]
        validate_text(number, "registration_number", nonempty=True)
        return number

    async def key_cards(self, room: RoomIdentity) -> KeyCardSetup:
        response = await self._request("/key-cards/room-setups", room, "keys", 510)
        fields = ("setup_id", "lock_id", "encoder_profile")
        for field in fields:
            validate_text(response[field], field, nonempty=True)
        return KeyCardSetup(**{field: response[field] for field in fields})


# dex:group group-id:registration group-label:"Register room"
# dex:explanation text:"Get the room's registration number using a stable PMS reference."
class RequestRegistrationNumber(Step[Registration]):
    def __init__(self, services: HotelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        timeout = timedelta(seconds=30)
        return StepOptions(
            execute_method_timeout=timeout,
            heartbeat_timeout=timeout,
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=3)),
        ).on_execute_failure_proceed_to(RetryRegistrationNumber)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Registration
    ) -> StepDecision:
        number = await self.services.registration_number(input.room)
        return go_to(SaveRegistration, IssuedRegistration(input, number))


# dex:group group-id:registration group-label:"Register room"
# dex:explanation text:"Wait before starting another PMS retry window."
class RetryRegistrationNumber(Step[Registration]):
    def wait_for(self, context: Context, input: Registration) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Registration) -> StepDecision:
        return go_to(RequestRegistrationNumber, input)


# dex:group group-id:registration group-label:"Register room"
# dex:explanation text:"Save the initial room record and schedule key-card setup."
class SaveRegistration(Step[IssuedRegistration]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM_STATE.lock(),))

    def execute(self, context: Context, input: IssuedRegistration) -> StepDecision:
        room = input.request.room
        details = input.request.details
        save_room(
            context,
            RoomState(
                hotel_code=room.hotel_code,
                room_number=room.room_number,
                status=details.status,
                rate_class=details.rate_class,
                housekeeping_notes=details.housekeeping_notes,
                last_cleaned_at=details.last_cleaned_at,
                registration_number=input.registration_number,
                revision=1,
            ),
        )
        return go_to(SetUpKeyCards, room)


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Configure the room's lock and encoder using a stable setup reference."
class SetUpKeyCards(Step[RoomIdentity]):
    def __init__(self, services: HotelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        timeout = timedelta(minutes=9)
        return StepOptions(
            execute_method_timeout=timeout,
            heartbeat_timeout=timeout,
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RetryKeyCards)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomIdentity
    ) -> StepDecision:
        setup = await self.services.key_cards(input)
        return go_to(SaveKeyCards, setup)


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Wait before starting another key-card retry window."
class RetryKeyCards(Step[RoomIdentity]):
    def wait_for(self, context: Context, input: RoomIdentity) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: RoomIdentity) -> StepDecision:
        return go_to(SetUpKeyCards, input)


# dex:group group-id:key-cards group-label:"Set up key cards"
# dex:explanation text:"Merge key-card setup into the current room record and keep the room active."
class SaveKeyCards(Step[KeyCardSetup]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ROOM_STATE.lock(),))

    def execute(self, context: Context, input: KeyCardSetup) -> StepDecision:
        room = ROOM_STATE.get(context)
        if room.key_card_setup != input:
            save_room(context, replace(room, key_card_setup=input, revision=room.revision + 1))
        return dead_end()


class HotelRoom(Flow[Registration]):
    def __init__(self, services: HotelServices):
        self.request_registration = RequestRegistrationNumber(services)
        self.retry_registration = RetryRegistrationNumber()
        self.save_registration = SaveRegistration()
        self.set_up_key_cards = SetUpKeyCards(services)
        self.retry_key_cards = RetryKeyCards()
        self.save_key_cards = SaveKeyCards()

    def get_steps(self) -> StepList[Registration]:
        return StepList.start_step(self.request_registration).other_steps(
            self.retry_registration,
            self.save_registration,
            self.set_up_key_cards,
            self.retry_key_cards,
            self.save_key_cards,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORIGINAL_REGISTRATION, ROOM_STATE, REVISION)

    @rpc(lock_attributes=(ROOM_STATE.lock(),))
    def update_room(self, context: Context, input: RoomUpdate) -> RPCResult[UpdateReply]:
        room = ROOM_STATE.get(context)
        if room is None:
            return RPCResult(UpdateReply(error="registration_pending"))
        if room.revision != input.expected_revision:
            return RPCResult(UpdateReply(error="revision_conflict"))

        allowed = {"status", "rate_class", "housekeeping_notes", "last_cleaned_at"}
        if not input.changes or input.changes.keys() - allowed:
            return RPCResult(UpdateReply(error="Provide at least one editable room field"))
        try:
            details = replace(
                RoomDetails(room.status, room.rate_class, room.housekeeping_notes, room.last_cleaned_at),
                **input.changes,
            )
        except (ValueError, OverflowError) as error:
            return RPCResult(UpdateReply(error=str(error)))

        updated = replace(
            room,
            status=details.status,
            rate_class=details.rate_class,
            housekeeping_notes=details.housekeeping_notes,
            last_cleaned_at=details.last_cleaned_at,
            revision=room.revision + 1,
        )
        save_room(context, updated)
        return RPCResult(UpdateReply(room=updated))

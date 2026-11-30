"""RoomFlow: one long-lived Flow per room (Flow ID = hotel code + room number)."""
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowConfig, PersistenceSchema, RPCResult,
    RetryPolicy, Step, StepDecision, StepList, StepOptions, dead_end, go_to, rpc,
)

from . import services

STATUSES = ("clean_vacant", "occupied", "needs_cleaning", "out_of_order")
FLOW_ID_SEP = "~"  # row key template in attribute-store.yaml splits on this


def room_flow_id(hotel_code: str, room_number: str) -> str:
    return f"room{FLOW_ID_SEP}{hotel_code}{FLOW_ID_SEP}{room_number}"


def attribute_store_names() -> list[str]:
    raw = os.environ.get("ROOM_ATTRIBUTE_STORES", "room_states")
    return [n for n in raw.split(",") if n.strip()]


# Attribute names are the column names of table room_states (see db/room_states.sql).
SYNC = True
ROOM_STATUS = Attribute("room_status", str, sync_to_attribute_store=SYNC)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=SYNC)
HOUSEKEEPING_NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=SYNC)
LAST_CLEANED_AT = Attribute("last_cleaned_at", datetime, sync_to_attribute_store=SYNC)
REGISTRATION_NUMBER = Attribute("registration_number", str, sync_to_attribute_store=SYNC)
KEY_CARD_SETUP_ID = Attribute("key_card_setup_id", str, sync_to_attribute_store=SYNC)
KEY_CARD_LOCK_ID = Attribute("key_card_lock_id", str, sync_to_attribute_store=SYNC)
KEY_CARD_ENCODER_PROFILE = Attribute("key_card_encoder_profile", str, sync_to_attribute_store=SYNC)
# Bumped on every committed change; also the lock every writer takes, and what screens wait on.
VERSION = Attribute("version", int, sync_to_attribute_store=SYNC)
ALL_ATTRIBUTES = (ROOM_STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT,
                  REGISTRATION_NUMBER, KEY_CARD_SETUP_ID, KEY_CARD_LOCK_ID,
                  KEY_CARD_ENCODER_PROFILE, VERSION)


@dataclass(frozen=True)
class RoomDetails:
    hotel_code: str
    room_number: str
    rate_class: str
    status: str = "clean_vacant"
    housekeeping_notes: str = ""


@dataclass(frozen=True)
class RegisteredRoom:
    details: RoomDetails
    registration_number: str


@dataclass(frozen=True)
class KeyCardResult:
    details: RoomDetails
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomChange:
    """Only fields that are set change. expected_version, when set, makes the change
    apply only to that version of the room."""
    status: str | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None
    append_note: str | None = None
    mark_cleaned: bool = False
    expected_version: int | None = None


@dataclass(frozen=True)
class ChangeResult:
    applied: bool
    reason: str  # "" when applied; otherwise why it was refused
    version: int


# dex:group group-id:register group-label:"Register"
# dex:explanation text:"Ask the property management system for the room's registration number."
class RequestRegistrationNumber(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=60))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomDetails
    ) -> StepDecision:
        # Reference = Flow ID: repeated calls return the same number.
        number = await services.issue_registration_number(
            f"pms:{context.flow_id}", input.hotel_code, input.room_number)
        return go_to(SaveRoom, RegisteredRoom(input, number))


# dex:group group-id:register group-label:"Register"
# dex:explanation text:"Save the room record with its registration number."
class SaveRoom(Step[RegisteredRoom]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: RegisteredRoom) -> StepDecision:
        d = input.details
        ROOM_STATUS.set(context, d.status)
        RATE_CLASS.set(context, d.rate_class)
        HOUSEKEEPING_NOTES.set(context, d.housekeeping_notes)
        REGISTRATION_NUMBER.set(context, input.registration_number)
        VERSION.set(context, 1)
        return go_to(SetUpKeyCards, d)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Set up key cards; slow external call, holds no lock."
class SetUpKeyCards(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        # One call answers within 8 minutes. Heartbeat timeout must cover the silent call.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(total_duration=timedelta(hours=6)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomDetails
    ) -> StepDecision:
        r = await services.setup_key_cards(
            f"keys:{context.flow_id}", input.hotel_code, input.room_number)
        return go_to(SaveKeyCards, KeyCardResult(input, r.setup_id, r.lock_id, r.encoder_profile))


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room."
class SaveKeyCards(Step[KeyCardResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: KeyCardResult) -> StepDecision:
        KEY_CARD_SETUP_ID.set(context, input.setup_id)
        KEY_CARD_LOCK_ID.set(context, input.lock_id)
        KEY_CARD_ENCODER_PROFILE.set(context, input.encoder_profile)
        VERSION.set(context, VERSION.get(context) + 1)
        return dead_end()


class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.request_registration_number = RequestRegistrationNumber()
        self.save_room = SaveRoom()
        self.set_up_key_cards = SetUpKeyCards()
        self.save_key_cards = SaveKeyCards()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.request_registration_number).other_steps(
            self.save_room, self.set_up_key_cards, self.save_key_cards)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(*ALL_ATTRIBUTES)

    @rpc(lock_attributes=(VERSION.lock(),))
    def change_room(self, context: Context, change: RoomChange) -> RPCResult[ChangeResult]:
        """Locks the room: a concurrent change fails with a lock conflict and is retried by the caller."""
        version = VERSION.get(context)
        if version == 0:
            return RPCResult(ChangeResult(False, "room is not registered yet", 0))
        if change.expected_version is not None and change.expected_version != version:
            return RPCResult(ChangeResult(False, "room changed since you read it", version))
        if change.status is not None and change.status not in STATUSES:
            return RPCResult(ChangeResult(False, f"unknown status {change.status!r}", version))
        if change.rate_class is not None and not change.rate_class.strip():
            return RPCResult(ChangeResult(False, "rate class must not be empty", version))
        if change.status is not None:
            ROOM_STATUS.set(context, change.status)
        if change.rate_class is not None:
            RATE_CLASS.set(context, change.rate_class)
        notes = HOUSEKEEPING_NOTES.get(context)
        if change.housekeeping_notes is not None:
            notes = change.housekeeping_notes
        if change.append_note:
            notes = f"{notes}\n{change.append_note}" if notes else change.append_note
        if notes != HOUSEKEEPING_NOTES.get(context):
            HOUSEKEEPING_NOTES.set(context, notes)
        if change.mark_cleaned:
            ROOM_STATUS.set(context, "clean_vacant")
            LAST_CLEANED_AT.set(context, datetime.now(timezone.utc))
        VERSION.set(context, version + 1)
        return RPCResult(ChangeResult(True, "", version + 1))


def flow_config() -> FlowConfig:
    return FlowConfig(attribute_store_names=attribute_store_names())

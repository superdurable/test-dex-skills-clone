"""One long-lived Flow per guest room. Flow ID: room-{hotel_code}-{room_number}."""
from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx

from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepOptions, dead_end, go_to, rpc,
)

STATUSES = ("clean_vacant", "occupied", "needs_cleaning", "out_of_order")


def room_flow_id(hotel_code: str, room_number: str) -> str:
    return f"room-{hotel_code}-{room_number}"


def services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


@dataclass(frozen=True)
class RoomDetails:
    """Details given at registration; the start input and the duplicate-check key."""
    hotel_code: str
    room_number: str
    rate_class: str
    status: str = "clean_vacant"
    housekeeping_notes: str = ""


@dataclass(frozen=True)
class RegistrationResult:
    hotel_code: str
    room_number: str
    registration_number: str


@dataclass(frozen=True)
class KeyCardResult:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomChange:
    """A change to a room. expected_version is required: the version the person saw."""
    expected_version: int
    status: str | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None


@dataclass(frozen=True)
class RoomChangeResult:
    applied: bool
    version: int
    reason: str = ""


# Plain Attributes are the columns of table room_states (row key room-{hotel_code}-{room_number}).
# Names are already snake_case.
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=True)
HOUSEKEEPING_NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
LAST_CLEANED_AT = Attribute("last_cleaned_at", str, sync_to_attribute_store=True)  # ISO-8601 UTC, "" = never
REGISTRATION_NUMBER = Attribute("registration_number", str, sync_to_attribute_store=True)
KEY_CARD_SETUP_ID = Attribute("key_card_setup_id", str, sync_to_attribute_store=True)
KEY_CARD_LOCK_ID = Attribute("key_card_lock_id", str, sync_to_attribute_store=True)
KEY_CARD_ENCODER_PROFILE = Attribute("key_card_encoder_profile", str, sync_to_attribute_store=True)
# Bumped by every change; the lock for every read-modify-write, and what watchers wait on.
VERSION = Attribute("version", int, sync_to_attribute_store=True)
# Not projected: what registration was asked for, to compare repeated registrations.
REGISTERED_DETAILS = Attribute("registered_details", RoomDetails)

ALL_STATE = (STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT, REGISTRATION_NUMBER,
             KEY_CARD_SETUP_ID, KEY_CARD_LOCK_ID, KEY_CARD_ENCODER_PROFILE, VERSION)


# dex:group group-id:registration group-label:"Registration"
# dex:explanation text:"Ask the property management system for the registration number, keyed by a fixed reference."
class RequestRegistrationNumber(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30),
                           execute_retry=RetryPolicy(initial_interval=timedelta(seconds=1),
                                                     maximum_interval=timedelta(seconds=30)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomDetails
    ) -> StepDecision:
        ref = f"pms-{room_flow_id(input.hotel_code, input.room_number)}"
        async with httpx.AsyncClient(timeout=20) as http:
            r = await http.post(f"{services_url()}/pms/registration-numbers", json={
                "reference": ref, "hotel_code": input.hotel_code, "room_number": input.room_number})
            r.raise_for_status()
            number = r.json()["registration_number"]
        return go_to(RecordRegistration, RegistrationResult(input.hotel_code, input.room_number, number))


# dex:group group-id:registration group-label:"Registration"
# dex:explanation text:"Save the registration number on the room, under the room lock."
class RecordRegistration(Step[RegistrationResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: RegistrationResult) -> StepDecision:
        REGISTRATION_NUMBER.set(context, input.registration_number)
        VERSION.set(context, VERSION.get(context) + 1)
        return go_to(SetUpKeyCards, input)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Set up key cards (minutes long, no lock held); the reference makes repeats one setup."
class SetUpKeyCards(Step[RegistrationResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5),
                                      maximum_interval=timedelta(minutes=2),
                                      total_duration=timedelta(hours=24)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RegistrationResult
    ) -> StepDecision:
        ref = f"keys-{room_flow_id(input.hotel_code, input.room_number)}"
        async with httpx.AsyncClient(timeout=httpx.Timeout(9 * 60 + 30)) as http:
            r = await http.post(f"{services_url()}/key-cards/room-setups", json={
                "reference": ref, "hotel_code": input.hotel_code, "room_number": input.room_number})
            r.raise_for_status()
            body = r.json()
        return go_to(RecordKeyCards, KeyCardResult(body["setup_id"], body["lock_id"], body["encoder_profile"]))


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room, under the room lock."
class RecordKeyCards(Step[KeyCardResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: KeyCardResult) -> StepDecision:
        KEY_CARD_SETUP_ID.set(context, input.setup_id)
        KEY_CARD_LOCK_ID.set(context, input.lock_id)
        KEY_CARD_ENCODER_PROFILE.set(context, input.encoder_profile)
        VERSION.set(context, VERSION.get(context) + 1)
        return dead_end()  # the Flow stays open: it is the room's record


class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.request_registration_number = RequestRegistrationNumber()
        self.record_registration = RecordRegistration()
        self.set_up_key_cards = SetUpKeyCards()
        self.record_key_cards = RecordKeyCards()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.request_registration_number).other_steps(
            self.record_registration, self.set_up_key_cards, self.record_key_cards)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(*ALL_STATE, REGISTERED_DETAILS)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(VERSION.lock(),))
    def change_room(self, context: Context, change: RoomChange) -> RPCResult[RoomChangeResult]:
        """Atomic compare-and-set on the room version. Fails fast with a lock conflict if busy."""
        version = VERSION.get(context)
        if change.expected_version != version:
            return RPCResult(RoomChangeResult(False, version, "stale: room changed, reload and try again"))
        if change.status is not None and change.status not in STATUSES:
            return RPCResult(RoomChangeResult(False, version, f"invalid status {change.status!r}"))
        if change.rate_class is not None and not change.rate_class.strip():
            return RPCResult(RoomChangeResult(False, version, "rate_class must not be empty"))
        if change.status is not None:
            if change.status == "clean_vacant" and STATUS.get(context) != "clean_vacant":
                LAST_CLEANED_AT.set(context, datetime.now(timezone.utc).isoformat())
            STATUS.set(context, change.status)
        if change.rate_class is not None:
            RATE_CLASS.set(context, change.rate_class)
        if change.housekeeping_notes is not None:
            HOUSEKEEPING_NOTES.set(context, change.housekeeping_notes)
        VERSION.set(context, version + 1)
        return RPCResult(RoomChangeResult(True, version + 1))

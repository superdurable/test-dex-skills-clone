"""HotelRoomFlow: one long-lived Flow owns each guest room's live state."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta

from dex import (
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
    dead_end,
    go_to,
    rpc,
)

from hotel_room_registry.key_card_service import KeyCardService, KeyCardSetup
from hotel_room_registry.property_management_service import PropertyManagementSystem

# Server-side Attribute Store that projects rooms to the PostgreSQL table room_states.
ROOM_STATE_STORE = "roomStateStore"

ROOM_STATUSES = ("cleanAndVacant", "occupied", "needsCleaning", "outOfOrder")


@dataclass(frozen=True)
class RoomRegistration:
    """The complete registration details a manager submits."""

    hotel_code: str = field(metadata={"dex_json_name": "hotelCode"})
    room_number: str = field(metadata={"dex_json_name": "roomNumber"})
    status: str
    rate_class: str = field(metadata={"dex_json_name": "rateClass"})
    housekeeping_notes: str = field(metadata={"dex_json_name": "housekeepingNotes"})
    # RFC 3339 time the room was last cleaned.
    last_cleaned_at: str = field(metadata={"dex_json_name": "lastCleanedAt"})


@dataclass(frozen=True)
class RoomStatusChange:
    status: str
    # RFC 3339 time reported by the housekeeper's device; required for cleanAndVacant.
    cleaned_at: str | None = field(default=None, metadata={"dex_json_name": "cleanedAt"})


@dataclass(frozen=True)
class HousekeepingNotesChange:
    housekeeping_notes: str = field(metadata={"dex_json_name": "housekeepingNotes"})


@dataclass(frozen=True)
class RateClassChange:
    rate_class: str = field(metadata={"dex_json_name": "rateClass"})


@dataclass(frozen=True)
class RoomState:
    # Issued by the property management system when the record is saved.
    registration_number: str | None = field(
        default=None, metadata={"dex_json_name": "registrationNumber"}
    )
    status: str | None = None
    rate_class: str | None = field(default=None, metadata={"dex_json_name": "rateClass"})
    housekeeping_notes: str | None = field(
        default=None, metadata={"dex_json_name": "housekeepingNotes"}
    )
    last_cleaned_at: str | None = field(default=None, metadata={"dex_json_name": "lastCleanedAt"})
    key_card_setup: KeyCardSetup | None = field(
        default=None, metadata={"dex_json_name": "keyCardSetup"}
    )
    # Set when key-card setup failed after its retries.
    key_card_error: str | None = field(default=None, metadata={"dex_json_name": "keyCardError"})
    # 0 until the room record is saved.
    revision: int = 0


@dataclass(frozen=True)
class RoomChangeOutcome:
    applied: bool
    reason: str = ""
    room: RoomState | None = None


# Every Step and RPC that changes the room locks revision and increments it in the same commit.
REVISION = Attribute("revision", int)
REGISTRATION_NUMBER = Attribute("registration_number", str, sync_to_attribute_store=True)
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=True)
HOUSEKEEPING_NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
LAST_CLEANED_AT = Attribute("last_cleaned_at", str, sync_to_attribute_store=True)
KEY_CARD_SETUP = Attribute("key_card_setup", KeyCardSetup, sync_to_attribute_store=True)
KEY_CARD_ERROR = Attribute("key_card_error", str, sync_to_attribute_store=True)

KEY_CARD_ATTEMPT_LIMIT = timedelta(minutes=15)
KEY_CARD_RETRY_BUDGET = timedelta(hours=1)
# Client timeouts for the blocking fakes, shorter than the attempt limits that cover them.
KEY_CARD_CALL_TIMEOUT = timedelta(minutes=12)
PROPERTY_SYSTEM_CALL_TIMEOUT = timedelta(seconds=30)

NOT_SAVED_YET = RoomChangeOutcome(applied=False, reason="the room record is not saved yet")


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room record and advance its revision."
class RecordKeyCardResult(Step[KeyCardSetup]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: KeyCardSetup) -> StepDecision:
        KEY_CARD_SETUP.set(context, input)
        REVISION.set(context, REVISION.get(context) + 1)
        # No Step stays active; the room Flow keeps running so its RPCs accept later changes.
        return dead_end()


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Set up the room's key cards without holding the room's revision lock."
class SetUpKeyCards(Step[RoomRegistration]):
    def __init__(self, key_cards: KeyCardService) -> None:
        self.key_cards = key_cards

    def execute(self, context: Context, input: RoomRegistration) -> StepDecision:
        setup = self.key_cards.set_up_room_key_cards(
            f"{context.flow_id}-keycards",
            input.hotel_code,
            input.room_number,
            timeout=KEY_CARD_CALL_TIMEOUT,
        )
        return go_to(RecordKeyCardResult, setup)

    def get_step_options(self) -> StepOptions:
        # The provider call is silent for minutes; the default heartbeat timeout would fail it.
        return StepOptions(
            execute_method_timeout=KEY_CARD_ATTEMPT_LIMIT,
            heartbeat_timeout=KEY_CARD_ATTEMPT_LIMIT,
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=KEY_CARD_RETRY_BUDGET),
        ).on_execute_failure_proceed_to(RecordKeyCardFailure)


# dex:group group-id:key-cards group-label:"Key cards"
# dex:explanation text:"Record that key-card setup failed, keeping the room open for changes."
class RecordKeyCardFailure(Step[RoomRegistration]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: RoomRegistration) -> StepDecision:
        recovery_error = context.recovery_error
        KEY_CARD_ERROR.set(
            context,
            recovery_error.detail if recovery_error is not None else "key-card setup failed",
        )
        REVISION.set(context, REVISION.get(context) + 1)
        return dead_end()


@dataclass(frozen=True)
class NumberedRoomRegistration:
    """The registration plus the number the property system issued for it."""

    registration: RoomRegistration
    registration_number: str = field(metadata={"dex_json_name": "registrationNumber"})


# dex:group group-id:register group-label:"Register"
# dex:explanation text:"Save the room record with its registration number and set revision 1."
class SaveRoomRecord(Step[NumberedRoomRegistration]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: NumberedRoomRegistration) -> StepDecision:
        registration = input.registration
        # Re-check under the lock: a record already saved is never overwritten.
        if REVISION.get(context) == 0:
            REGISTRATION_NUMBER.set(context, input.registration_number)
            STATUS.set(context, registration.status)
            RATE_CLASS.set(context, registration.rate_class)
            HOUSEKEEPING_NOTES.set(context, registration.housekeeping_notes)
            LAST_CLEANED_AT.set(context, registration.last_cleaned_at)
            REVISION.set(context, 1)
        return go_to(SetUpKeyCards, registration)


# dex:group group-id:register group-label:"Register"
# dex:explanation text:"Get the room's registration number from the property system without holding the revision lock."
class IssueRegistrationNumber(Step[RoomRegistration]):
    def __init__(self, property_system: PropertyManagementSystem) -> None:
        self.property_system = property_system

    # Unlocked: the update RPCs take the revision lock, so no external call runs under it.
    def execute(self, context: Context, input: RoomRegistration) -> StepDecision:
        registration_number = self.property_system.issue_room_registration_number(
            f"{context.flow_id}-registration",
            input.hotel_code,
            input.room_number,
            timeout=PROPERTY_SYSTEM_CALL_TIMEOUT,
        )
        return go_to(
            SaveRoomRecord,
            NumberedRoomRegistration(registration=input, registration_number=registration_number),
        )


def _is_rfc3339(value: str) -> bool:
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


class HotelRoomFlow(Flow[RoomRegistration]):
    revision = REVISION
    registration_number = REGISTRATION_NUMBER
    status = STATUS
    rate_class = RATE_CLASS
    housekeeping_notes = HOUSEKEEPING_NOTES
    last_cleaned_at = LAST_CLEANED_AT
    key_card_setup = KEY_CARD_SETUP
    key_card_error = KEY_CARD_ERROR

    def __init__(
        self, property_system: PropertyManagementSystem, key_cards: KeyCardService
    ) -> None:
        self.issue_registration_number = IssueRegistrationNumber(property_system)
        self.save_room_record = SaveRoomRecord()
        self.set_up_key_cards = SetUpKeyCards(key_cards)
        self.record_key_card_result = RecordKeyCardResult()
        self.record_key_card_failure = RecordKeyCardFailure()

    def get_steps(self) -> StepList[RoomRegistration]:
        return StepList.start_step(self.issue_registration_number).other_steps(
            self.save_room_record,
            self.set_up_key_cards,
            self.record_key_card_result,
            self.record_key_card_failure,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            self.revision,
            self.registration_number,
            self.status,
            self.rate_class,
            self.housekeeping_notes,
            self.last_cleaned_at,
            self.key_card_setup,
            self.key_card_error,
        )

    @rpc(lock_attributes=(REVISION.lock(),))
    def update_room_status(
        self, context: Context, input: RoomStatusChange
    ) -> RPCResult[RoomChangeOutcome]:
        current = self.revision.get(context)
        if current <= 0:
            return RPCResult(NOT_SAVED_YET)
        if input.status not in ROOM_STATUSES:
            return RPCResult(
                RoomChangeOutcome(applied=False, reason=f"unknown room status {input.status}")
            )
        if input.status == "cleanAndVacant":
            if input.cleaned_at is None or not _is_rfc3339(input.cleaned_at):
                return RPCResult(
                    RoomChangeOutcome(
                        applied=False, reason="a clean room needs the time it was cleaned"
                    )
                )
            self.last_cleaned_at.set(context, input.cleaned_at)
        self.status.set(context, input.status)
        return RPCResult(self._advance_revision(context, current))

    @rpc(lock_attributes=(REVISION.lock(),))
    def update_housekeeping_notes(
        self, context: Context, input: HousekeepingNotesChange
    ) -> RPCResult[RoomChangeOutcome]:
        current = self.revision.get(context)
        if current <= 0:
            return RPCResult(NOT_SAVED_YET)
        self.housekeeping_notes.set(context, input.housekeeping_notes)
        return RPCResult(self._advance_revision(context, current))

    @rpc(lock_attributes=(REVISION.lock(),))
    def update_rate_class(
        self, context: Context, input: RateClassChange
    ) -> RPCResult[RoomChangeOutcome]:
        current = self.revision.get(context)
        if current <= 0:
            return RPCResult(NOT_SAVED_YET)
        if not input.rate_class.strip():
            return RPCResult(RoomChangeOutcome(applied=False, reason="a rate class is required"))
        self.rate_class.set(context, input.rate_class)
        return RPCResult(self._advance_revision(context, current))

    @rpc
    def describe_room(self, context: Context) -> RPCResult[RoomState]:
        return RPCResult(self._read_room_state(context))

    def _advance_revision(self, context: Context, current: int) -> RoomChangeOutcome:
        self.revision.set(context, current + 1)
        return RoomChangeOutcome(applied=True, room=self._read_room_state(context))

    def _read_room_state(self, context: Context) -> RoomState:
        return RoomState(
            registration_number=self.registration_number.get(context),
            status=self.status.get(context),
            rate_class=self.rate_class.get(context),
            housekeeping_notes=self.housekeeping_notes.get(context),
            last_cleaned_at=self.last_cleaned_at.get(context),
            key_card_setup=self.key_card_setup.get(context),
            key_card_error=self.key_card_error.get(context),
            revision=self.revision.get(context),
        )

"""RoomFlow: the live record of one hotel room (one Flow per hotel code + room number)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import Enum

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepOptions,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from .external import KeyCardSetup, set_up_key_cards

ATTRIBUTE_STORE_NAME = "rooms"


class RoomStatus(str, Enum):
    CLEAN_VACANT = "clean_vacant"
    OCCUPIED = "occupied"
    NEEDS_CLEANING = "needs_cleaning"
    OUT_OF_ORDER = "out_of_order"


class KeyCardStatus(str, Enum):
    PENDING = "pending"
    READY = "ready"
    FAILED = "failed"


class ChangeOutcome(str, Enum):
    APPLIED = "applied"
    STALE_TRY_AGAIN = "stale_try_again"  # someone else changed the room first
    REJECTED = "rejected"  # invalid change; retrying the same request will not help
    NOT_READY_TRY_AGAIN = "not_ready_try_again"  # room record is still being set up


@dataclass(frozen=True)
class RoomDetails:
    """Registration request and Flow start input. Hotel code and room number form the Flow ID."""

    hotel_code: str
    room_number: str
    rate_class: str
    housekeeping_notes: str = ""


@dataclass(frozen=True)
class RoomChange:
    """A change from a device. Unset fields stay as they are.

    `expected_revision` is the revision the person saw; it makes concurrent edits explicit.
    `occurred_at` is the device-supplied time of the change (business facts come from the
    caller; the Flow never reads the wall clock). It is the cleaning time when the room
    becomes clean and vacant.
    """

    expected_revision: int
    occurred_at: datetime
    status: RoomStatus | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None


@dataclass(frozen=True)
class ChangeResult:
    outcome: ChangeOutcome
    revision: int
    reason: str = ""


# One Attribute per column of the SQL table room_states (hotel_code and room_number come from
# the Flow ID through the store's row key template). Values are plain strings/ints/datetimes
# so they map to text, integer and timestamptz columns.
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=True)
HOUSEKEEPING_NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
LAST_CLEANED_AT = Attribute("last_cleaned_at", datetime, sync_to_attribute_store=True)
KEY_CARD_STATUS = Attribute("key_card_status", str, sync_to_attribute_store=True)
KEY_CARD_REFERENCE = Attribute("key_card_reference", str, sync_to_attribute_store=True)
# Revision counts committed changes. Every writer locks it, and watchers wait on it.
REVISION = Attribute("revision", int, sync_to_attribute_store=True)

# Never published: a room record lives until an (out-of-scope) decommission action exists.
DECOMMISSION = Channel("decommission", bool)


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Save the room record with its initial state, so registration can return."
class RegisterRoom(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        # The Flow decides the initial status: a new room is clean and vacant.
        STATUS.set(context, RoomStatus.CLEAN_VACANT.value)
        RATE_CLASS.set(context, input.rate_class)
        HOUSEKEEPING_NOTES.set(context, input.housekeeping_notes)
        KEY_CARD_STATUS.set(context, KeyCardStatus.PENDING.value)
        REVISION.set(context, 1)
        return go_to(ProvisionKeyCards, input)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Set up key cards in the key-card system; takes several minutes."
class ProvisionKeyCards(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        method_timeout = timedelta(minutes=15)
        attempts = 3
        return StepOptions(
            execute_method_timeout=method_timeout,
            heartbeat_timeout=method_timeout,
            execute_retry=RetryPolicy(
                maximum_attempts=attempts,
                total_duration=method_timeout * attempts + timedelta(minutes=5),
            ),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(RecordKeyCardFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RoomDetails
    ) -> StepDecision:
        # The Flow ID is the stable idempotency identity of the external call.
        setup = await set_up_key_cards(input.hotel_code, input.room_number, context.flow_id)
        return go_to(RecordKeyCards, setup)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room and bump its revision."
class RecordKeyCards(Step[KeyCardSetup]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: KeyCardSetup) -> StepDecision:
        KEY_CARD_STATUS.set(context, KeyCardStatus.READY.value)
        KEY_CARD_REFERENCE.set(context, input.reference)
        REVISION.set(context, REVISION.get(context) + 1)
        return go_to(RoomInService, None)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Mark key-card setup as failed after retries so staff can see it."
class RecordKeyCardFailure(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        KEY_CARD_STATUS.set(context, KeyCardStatus.FAILED.value)
        REVISION.set(context, REVISION.get(context) + 1)
        return go_to(RoomInService, None)


# dex:group group-id:service group-label:"In service"
# dex:explanation text:"Keep the room record open for changes until it is decommissioned."
class RoomInService(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DECOMMISSION.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("decommissioned")


class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.register_room = RegisterRoom()
        self.provision_key_cards = ProvisionKeyCards()
        self.record_key_cards = RecordKeyCards()
        self.record_key_card_failure = RecordKeyCardFailure()
        self.room_in_service = RoomInService()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.register_room).other_steps(
            self.provision_key_cards,
            self.record_key_cards,
            self.record_key_card_failure,
            self.room_in_service,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS,
            RATE_CLASS,
            HOUSEKEEPING_NOTES,
            LAST_CLEANED_AT,
            KEY_CARD_STATUS,
            KEY_CARD_REFERENCE,
            REVISION,
            DECOMMISSION,
        )

    # Locking REVISION makes the handler transactional and serializes it with every other
    # writer. A concurrent call gets a lock-conflict error that the boundary reports as
    # "try again"; nothing is applied then.
    @rpc(timeout=timedelta(seconds=10), lock_attributes=(REVISION.lock(),))
    def change_room(self, context: Context, change: RoomChange) -> RPCResult[ChangeResult]:
        revision = REVISION.get(context)
        if revision == 0:
            return RPCResult(ChangeResult(ChangeOutcome.NOT_READY_TRY_AGAIN, 0, "room is being set up"))
        if change.expected_revision != revision:
            return RPCResult(
                ChangeResult(ChangeOutcome.STALE_TRY_AGAIN, revision, "room changed since it was read")
            )
        if change.status is None and change.rate_class is None and change.housekeeping_notes is None:
            return RPCResult(ChangeResult(ChangeOutcome.REJECTED, revision, "no change requested"))
        if change.rate_class is not None and not change.rate_class.strip():
            return RPCResult(ChangeResult(ChangeOutcome.REJECTED, revision, "rate class is empty"))
        if change.status is not None:
            STATUS.set(context, RoomStatus(change.status).value)
            if RoomStatus(change.status) is RoomStatus.CLEAN_VACANT:
                LAST_CLEANED_AT.set(context, change.occurred_at)
        if change.rate_class is not None:
            RATE_CLASS.set(context, change.rate_class)
        if change.housekeeping_notes is not None:
            HOUSEKEEPING_NOTES.set(context, change.housekeeping_notes)
        REVISION.set(context, revision + 1)
        return RPCResult(ChangeResult(ChangeOutcome.APPLIED, revision + 1))

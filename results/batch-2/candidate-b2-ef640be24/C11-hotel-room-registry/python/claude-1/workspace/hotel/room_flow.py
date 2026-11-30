"""One long-lived Flow per hotel room: the room's own record."""
from dataclasses import dataclass
from datetime import datetime, timedelta

from dex import (
    Attribute, AsyncContext, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Wait, go_to,
    graceful_complete, rpc,
)

from services import set_up_key_cards

CLEAN_VACANT = "clean_vacant"
OCCUPIED = "occupied"
NEEDS_CLEANING = "needs_cleaning"
OUT_OF_ORDER = "out_of_order"
STATUSES = (CLEAN_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER)

# Every attribute is projected into room_states (column = attribute name).
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=True)
HOUSEKEEPING_NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
LAST_CLEANED = Attribute("last_cleaned", datetime, sync_to_attribute_store=True)
KEY_CARD_STATUS = Attribute("key_card_status", str, sync_to_attribute_store=True)
KEY_CARD_REF = Attribute("key_card_ref", str, sync_to_attribute_store=True)
# Bumped by every change; the optimistic-concurrency token and the watch signal.
VERSION = Attribute("version", int, sync_to_attribute_store=True)
DECOMMISSION = Channel("decommission", type(None))  # reserved; no user action publishes it

ATTRIBUTE_STORE = "room_states"


def room_flow_id(hotel_code: str, room_number: str) -> str:
    # The row key template of the store is `room~{hotel_code}~{room_number}`.
    return f"room~{hotel_code}~{room_number}"


@dataclass(frozen=True)
class RoomDetails:
    hotel_code: str
    room_number: str
    rate_class: str
    housekeeping_notes: str = ""
    status: str = CLEAN_VACANT


@dataclass(frozen=True)
class RoomChange:
    """A change made from a device. expected_version is the version the person saw."""
    expected_version: int
    status: str | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None
    cleaned_at: datetime | None = None  # supplied by the device; required for clean_vacant


@dataclass(frozen=True)
class ChangeResult:
    applied: bool
    version: int
    reason: str = ""  # "stale" or "invalid: ..." when not applied


@dataclass(frozen=True)
class KeyCardResult:
    reference: str


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Set up key cards with the key-card system; takes minutes."
class IssueKeyCards(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return (
            StepOptions(
                execute_method_timeout=timedelta(minutes=30),
                execute_retry=RetryPolicy(
                    initial_interval=timedelta(seconds=10), backoff_coefficient=2.0,
                    maximum_interval=timedelta(minutes=2), maximum_attempts=5,
                ),
            ).on_execute_failure_proceed_to(RecordKeyCardFailure)
        )

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        setup = set_up_key_cards(f"keycards:{context.flow_id}", input.hotel_code, input.room_number)
        return go_to(RecordKeyCards, KeyCardResult(setup.reference))


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Add the key-card result to the room record."
class RecordKeyCards(Step[KeyCardResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: KeyCardResult) -> StepDecision:
        KEY_CARD_STATUS.set(context, "ready")
        KEY_CARD_REF.set(context, input.reference)
        VERSION.set(context, VERSION.get(context) + 1)
        return go_to(AwaitDecommission, None)


# dex:group group-id:keycards group-label:"Key cards"
# dex:explanation text:"Record that key-card setup failed after all retries."
class RecordKeyCardFailure(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VERSION.lock(),))

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        KEY_CARD_STATUS.set(context, "failed")
        VERSION.set(context, VERSION.get(context) + 1)
        return go_to(AwaitDecommission, None)


# dex:group group-id:lifecycle group-label:"Room lifecycle"
# dex:explanation text:"Keep the room record open to receive changes until decommissioned."
class AwaitDecommission(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DECOMMISSION.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("decommissioned")


class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.issue_key_cards = IssueKeyCards()
        self.record_key_cards = RecordKeyCards()
        self.record_key_card_failure = RecordKeyCardFailure()
        self.await_decommission = AwaitDecommission()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.issue_key_cards).other_steps(
            self.record_key_cards, self.record_key_card_failure, self.await_decommission
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED,
            KEY_CARD_STATUS, KEY_CARD_REF, VERSION, DECOMMISSION,
        )

    # The lock serializes every writer of the room (RPCs and key-card recording).
    # A writer that finds it held fails at once with RpcLockConflictError; the
    # caller retries. The version check rejects a change made from a stale view.
    @rpc(timeout=timedelta(seconds=10), lock_attributes=(VERSION.lock(),))
    def change_room(self, context: Context, change: RoomChange) -> RPCResult[ChangeResult]:
        version = VERSION.get(context)
        if change.expected_version != version:
            return RPCResult(ChangeResult(False, version, "stale"))
        if change.status is not None and change.status not in STATUSES:
            return RPCResult(ChangeResult(False, version, f"invalid: unknown status {change.status}"))
        if change.status == CLEAN_VACANT and change.cleaned_at is None:
            return RPCResult(ChangeResult(False, version, "invalid: cleaned_at required for clean_vacant"))
        if change.rate_class is not None and not change.rate_class:
            return RPCResult(ChangeResult(False, version, "invalid: empty rate class"))
        if change.status is not None:
            STATUS.set(context, change.status)
        if change.rate_class is not None:
            RATE_CLASS.set(context, change.rate_class)
        if change.housekeeping_notes is not None:
            HOUSEKEEPING_NOTES.set(context, change.housekeeping_notes)
        if change.cleaned_at is not None:
            LAST_CLEANED.set(context, change.cleaned_at)
        VERSION.set(context, version + 1)
        return RPCResult(ChangeResult(True, version + 1))

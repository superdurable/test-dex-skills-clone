from dataclasses import dataclass
from datetime import timedelta
from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepOptions, Wait, dead_end, go_to, rpc)

# Each projected field is a separate column; revision fences every state change.
HOTEL = Attribute('hotel_code', str, sync_to_attribute_store=True)
NUMBER = Attribute('room_number', str, sync_to_attribute_store=True)
STATUS = Attribute('status', str, sync_to_attribute_store=True)
RATE = Attribute('rate_class', str, sync_to_attribute_store=True)
NOTES = Attribute('housekeeping_notes', str, sync_to_attribute_store=True)
CLEANED = Attribute('last_cleaned', str, sync_to_attribute_store=True)
KEYCARD = Attribute('keycard_result', str, sync_to_attribute_store=True)
REVISION = Attribute('revision', int, sync_to_attribute_store=True)
REGISTRATION = Attribute('registration_digest', str)
KEEP_OPEN = Channel('keep_open', bool)
FIELDS = (HOTEL, NUMBER, STATUS, RATE, NOTES, CLEANED, KEYCARD, REVISION)
STATUSES = ('clean and vacant', 'occupied', 'needs cleaning', 'out of order')

@dataclass(frozen=True)
class RoomDetails:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned: str

@dataclass(frozen=True)
class RoomChange:
    expected_revision: int
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned: str

@dataclass(frozen=True)
class ChangeResult:
    applied: bool
    revision: int
    message: str

# This fixed-result stand-in must be replaced by an idempotent provider that
# accepts the stable room ID as its idempotency key and reconciles uncertainty.
def setup_keycards(room_id: str) -> str:
    return 'keycards ready'

# dex:group group-id:setup group-label:"Room setup"
# dex:explanation text:"Set up the room's key cards independently of registration."
class SetUpKeycards(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        from dex import RetryPolicy
        return StepOptions(execute_method_timeout=timedelta(minutes=10), heartbeat_timeout=timedelta(minutes=10), execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=35)))

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        result = setup_keycards(context.flow_id)
        return go_to(RecordKeycards, result)

# dex:group group-id:setup group-label:"Room setup"
# dex:explanation text:"Record the key-card result without overwriting concurrent room changes."
class RecordKeycards(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        KEYCARD.set(context, input)
        REVISION.set(context, REVISION.get(context) + 1)
        return go_to(AwaitRoomChanges, None)

# dex:group group-id:live group-label:"Live room"
# dex:explanation text:"Keep the authoritative room available for device updates."
class AwaitRoomChanges(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(KEEP_OPEN.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AwaitRoomChanges, None)

class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.setup = SetUpKeycards()
        self.record = RecordKeycards()
        self.wait = AwaitRoomChanges()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.setup).other_steps(self.record, self.wait)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(*FIELDS, REGISTRATION, KEEP_OPEN)

    @rpc(lock_attributes=(REVISION.lock(),))
    def change_room(self, context: Context, input: RoomChange) -> RPCResult[ChangeResult]:
        revision = REVISION.get(context)
        if revision != input.expected_revision:
            return RPCResult(ChangeResult(False, revision, 'Room changed; refresh and try again.'))
        if input.status not in STATUSES or not input.rate_class:
            return RPCResult(ChangeResult(False, revision, 'Invalid status or rate class.'))
        STATUS.set(context, input.status)
        RATE.set(context, input.rate_class)
        NOTES.set(context, input.housekeeping_notes)
        CLEANED.set(context, input.last_cleaned)
        REVISION.set(context, revision + 1)
        return RPCResult(ChangeResult(True, revision + 1, 'Updated'))

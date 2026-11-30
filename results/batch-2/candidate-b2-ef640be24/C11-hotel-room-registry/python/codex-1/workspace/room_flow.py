from dataclasses import dataclass
from datetime import timedelta
from dex import Attribute, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepOptions, dead_end, go_to, rpc

HOTEL = Attribute("hotel_code", str, sync_to_attribute_store=True)
NUMBER = Attribute("room_number", str, sync_to_attribute_store=True)
STATUS = Attribute("status", str, sync_to_attribute_store=True)
RATE = Attribute("rate_class", str, sync_to_attribute_store=True)
NOTES = Attribute("housekeeping_notes", str, sync_to_attribute_store=True)
CLEANED = Attribute("last_cleaned", str, sync_to_attribute_store=True)
KEY_CARD = Attribute("key_card_result", str, sync_to_attribute_store=True)
REVISION = Attribute("revision", int, sync_to_attribute_store=True)
ATTRIBUTES = (HOTEL, NUMBER, STATUS, RATE, NOTES, CLEANED, KEY_CARD, REVISION)
VALID_STATUSES = {"clean and vacant", "occupied", "needs cleaning", "out of order"}

@dataclass(frozen=True)
class RoomDetails:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned: str

@dataclass(frozen=True)
class ChangeRoom:
    expected_revision: int
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned: str

@dataclass(frozen=True)
class ChangeResult:
    applied: bool
    revision: int

# This placeholder is deterministic and has no side effects. A real provider must
# honor the stable key even across worker crashes and uncertain responses.
def setup_key_cards(idempotency_key: str) -> str:
    return "key cards ready"

# dex:group group-id:setup group-label:"Key cards"
# dex:explanation text:"Set up key cards with a stable room identity."
class SetupKeyCards(Step[RoomDetails]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=10))

    def execute(self, context: Context, input: RoomDetails) -> StepDecision:
        result = setup_key_cards(context.flow_id)
        return go_to(RecordKeyCards, result)

# dex:group group-id:record group-label:"Record result"
# dex:explanation text:"Record the key card result on the room."
class RecordKeyCards(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVISION.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        KEY_CARD.set(context, input)
        REVISION.set(context, REVISION.get(context) + 1)
        return dead_end()

class RoomFlow(Flow[RoomDetails]):
    def __init__(self) -> None:
        self.setup = SetupKeyCards()
        self.record = RecordKeyCards()

    def get_steps(self) -> StepList[RoomDetails]:
        return StepList.start_step(self.setup).other_steps(self.record)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(*ATTRIBUTES)

    @rpc(lock_attributes=(REVISION.lock(),))
    def change_room(self, context: Context, input: ChangeRoom) -> RPCResult[ChangeResult]:
        revision = REVISION.get(context)
        if input.expected_revision != revision:
            return RPCResult(ChangeResult(False, revision))
        if input.status not in VALID_STATUSES or not input.rate_class:
            raise ValueError("invalid status or empty rate class")
        STATUS.set(context, input.status)
        RATE.set(context, input.rate_class)
        NOTES.set(context, input.housekeeping_notes)
        CLEANED.set(context, input.last_cleaned)
        REVISION.set(context, revision + 1)
        return RPCResult(ChangeResult(True, revision + 1))

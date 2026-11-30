"""Purchase order flow. All outcome mutations share one Dex attribute lock."""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import math

from dex import (Attribute, Context, Flow, PersistenceSchema, RPCResult, Step,
                 StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
                 graceful_complete, rpc)

WINDOW = timedelta(hours=48)
OUTCOME = Attribute('outcome', str)
NOTE = Attribute('note', str)
DELIVERY = Attribute('delivery', str)

@dataclass(frozen=True)
class Answer:
    note: str


def fulfilment_service(order_id: str) -> str:
    """Fixed-result stand-in; a real service must deduplicate by order_id."""
    return 'accepted'


def closure_service(order_id: str) -> str:
    return 'closed'


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait for the supplier deadline."
class AwaitDeadline(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        remaining = (context.flow_started_at + WINDOW - datetime.now(timezone.utc)).total_seconds()
        return Wait.until(Timer.by_duration(timedelta(seconds=max(0, math.ceil(remaining)))))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(OUTCOME.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        if not OUTCOME.get(context):
            OUTCOME.set(context, 'cancelled')
            return dex_go_to(Finalize, None)
        return graceful_complete(None)


# dex:group group-id:completion group-label:"Completion"
# dex:explanation text:"Hand confirmed orders to fulfilment and close other orders."
class Finalize(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        outcome = OUTCOME.get(context)
        result = fulfilment_service(context.flow_id) if outcome == 'confirmed' else closure_service(context.flow_id)
        DELIVERY.set(context, result)
        return graceful_complete(outcome)


from dex import go_to as dex_go_to

class PurchaseOrder(Flow[None]):
    def __init__(self) -> None:
        self.deadline = AwaitDeadline()
        self.finalize = Finalize()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.deadline).other_steps(self.finalize)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(OUTCOME, NOTE, DELIVERY)

    def _decide(self, context: Context, requested: str, note: str) -> RPCResult[str]:
        current = OUTCOME.get(context)
        if current:
            return RPCResult(current)
        # Reject answers at or after the deadline even if the timer's worker is delayed.
        outcome = 'cancelled' if datetime.now(timezone.utc) >= context.flow_started_at + WINDOW else requested
        OUTCOME.set(context, outcome)
        if outcome != 'cancelled':
            NOTE.set(context, note)
        return RPCResult(outcome, next_steps=(StepMovement.of(self.finalize, None),),
                         canceling_steps=(self.deadline,))

    @rpc(lock_attributes=(OUTCOME.lock(),))
    def confirm_order(self, context: Context, input: Answer) -> RPCResult[str]:
        return self._decide(context, 'confirmed', input.note)

    @rpc(lock_attributes=(OUTCOME.lock(),))
    def decline_order(self, context: Context, input: Answer) -> RPCResult[str]:
        return self._decide(context, 'declined', input.note)

    @rpc(lock_attributes=(OUTCOME.lock(),))
    def cancel_order(self, context: Context) -> RPCResult[str]:
        return self._decide(context, 'cancelled', '')

from dataclasses import dataclass
from datetime import timedelta
from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, Wait, go_to, graceful_complete, rpc)

@dataclass(frozen=True)
class FieldworkRequest:
    number: str
    panel: str
    questionnaire: str

@dataclass(frozen=True)
class FieldworkOutcome:
    number: str
    panel: str
    status: str
    count: int = 0
    reason: str = ''

REQUEST = Attribute('fieldwork-request', FieldworkRequest)
OUTCOME = Attribute('fieldwork-outcome', FieldworkOutcome)
FINISH = Channel('finish-fieldwork', bool)

def panel_count(panel: str, questionnaire: str) -> int:
    """Stand-in for the panel service; failure panels begin with 'fail:'."""
    if panel.startswith('fail:'):
        raise ValueError('panel service reported failure')
    return 100

# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Wait for the panel to finish fieldwork."
class AwaitPanel(Step[FieldworkRequest]):
    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.until(FINISH.for_one())

    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        return go_to(CountResponses, input)

# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Ask the panel service for its final response count."
class CountResponses(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        try:
            outcome = FieldworkOutcome(input.number, input.panel, 'completed', panel_count(input.panel, input.questionnaire))
        except ValueError as exc:
            outcome = FieldworkOutcome(input.number, input.panel, 'failed', reason=str(exc))
        OUTCOME.set(context, outcome)
        return graceful_complete(outcome)

class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self) -> None:
        self.await_panel = AwaitPanel()
        self.count_responses = CountResponses()

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.await_panel).other_steps(self.count_responses)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REQUEST, OUTCOME, FINISH)

    @rpc
    def finish_fieldwork(self, context: Context) -> RPCResult[bool]:
        FINISH.publish(context, True)
        return RPCResult(True)

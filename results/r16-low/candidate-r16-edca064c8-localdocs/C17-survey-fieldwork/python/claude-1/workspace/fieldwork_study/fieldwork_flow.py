"""One fieldwork on one panel: a top-level Flow whose Flow ID is the fieldwork number."""
from __future__ import annotations

from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, force_complete, go_to,
    graceful_complete, rpc,
)

from .models import POLL_INTERVAL, FieldworkOutcome, FieldworkRequest
from .panel import PanelService

REQUEST = Attribute("request", FieldworkRequest)
OUTCOME = Attribute("outcome", FieldworkOutcome)
STOP_REQUESTS = Channel("stop-requests", bool)


async def stop_at_panel(panel: PanelService, number: str) -> FieldworkOutcome:
    """Idempotent: stops running fieldwork, leaves ended fieldwork unchanged."""
    result = await panel.stop(number)
    if result.status in ("running", "completed"):  # a stop answer may lack the count: re-read
        result = await panel.status(number)
    return result.outcome()


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start the fieldwork on the panel, once per run."
class StartAtPanel(Step[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self._panel = panel

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        await self._panel.start(
            f"{context.flow_id}:{context.run_id}", input.fieldwork_number, input.panel_id, input.questionnaire
        )
        return go_to(AwaitFieldwork, input)


# dex:group group-id:run group-label:"Fieldwork"
# dex:explanation text:"Check the panel until the fieldwork ends; a stop request wins."
class AwaitFieldwork(Step[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self._panel = panel

    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.any_of(STOP_REQUESTS.for_one(), Timer.by_duration(POLL_INTERVAL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        if not context.has_timer_fired():
            return go_to(StopAtPanel, input)
        status = await self._panel.status(input.fieldwork_number)
        if status.status == "running":
            return go_to(AwaitFieldwork, input)
        outcome = status.outcome()
        OUTCOME.set(context, outcome)
        return graceful_complete(outcome)


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"Stop the fieldwork at the panel so it stops paying respondents."
class StopAtPanel(Step[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self._panel = panel

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        outcome = await stop_at_panel(self._panel, input.fieldwork_number)
        OUTCOME.set(context, outcome)
        return graceful_complete(outcome)

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(total_duration=timedelta(days=2)))


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self._panel = panel
        self.start_at_panel = StartAtPanel(panel)
        self.await_fieldwork = AwaitFieldwork(panel)
        self.stop_at_panel = StopAtPanel(panel)

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.start_at_panel).other_steps(self.await_fieldwork, self.stop_at_panel)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REQUEST, OUTCOME, STOP_REQUESTS)

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """30 days passed: stop the fieldwork at the panel and end."""
        request = REQUEST.get(context)
        outcome = await stop_at_panel(self._panel, request.fieldwork_number)
        OUTCOME.set(context, outcome)
        return force_complete(outcome)

    @rpc(timeout=timedelta(seconds=10))
    def request_stop(self, context: Context) -> RPCResult[bool]:
        STOP_REQUESTS.publish(context, True)
        return RPCResult(True)

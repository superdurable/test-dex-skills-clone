from dataclasses import dataclass
from datetime import timedelta
from typing import Literal
from urllib.parse import quote

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowTimeoutPolicy,
    IdReusePolicy, PersistenceSchema, RetryPolicy, RPCResult, StartFlowOptions,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, dead_end,
    force_complete, go_to, rpc,
)

from .panel_service import PanelService


@dataclass(frozen=True)
class FieldworkInput:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class FieldworkOutcome:
    status: Literal["starting", "running", "completed", "failed", "stopped"]
    response_count: int | None = None
    reason: str | None = None
    stopped_by: str | None = None


@dataclass(frozen=True)
class StopRequest:
    reason: str
    study_run_id: str | None = None


@dataclass(frozen=True)
class FieldworkView:
    request: FieldworkInput
    outcome: FieldworkOutcome
    stop_request: StopRequest | None


FIELDWORK_REQUEST = Attribute("fieldwork-request", FieldworkInput)
FIELDWORK_OUTCOME = Attribute("fieldwork-outcome", FieldworkOutcome)
STOP_REQUEST = Attribute("fieldwork-stop-request", StopRequest)
STOP_SIGNALS = Channel("fieldwork-stop-signals", StopRequest)
MAX_FIELDWORK_TIME = timedelta(days=30)
PANEL_CALL_OPTIONS = StepOptions(
    execute_method_timeout=timedelta(seconds=15),
    heartbeat_timeout=timedelta(seconds=15),
    execute_retry=RetryPolicy(
        initial_interval=timedelta(seconds=1), maximum_attempts=3
    ),
)


def fieldwork_id(number: str) -> str:
    return "fieldwork-" + quote(number, safe="")


def fieldwork_start_options(input: FieldworkInput, request_id: str) -> StartFlowOptions:
    return StartFlowOptions(
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        timeout=MAX_FIELDWORK_TIME,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
    ).with_attribute(FIELDWORK_REQUEST, input).with_attribute(
        FIELDWORK_OUTCOME, FieldworkOutcome("starting")
    )


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Start respondent fieldwork with a stable panel service reference."
class StartFieldwork(Step[FieldworkInput]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def get_step_options(self) -> StepOptions:
        return PANEL_CALL_OPTIONS.on_execute_failure_proceed_to(RecoverStart)

    async def execute(self, context: AsyncContext, input: FieldworkInput) -> StepDecision:
        result = await self.panel.start(
            input.fieldwork_number, input.panel_id, input.questionnaire,
            reference=f"fieldwork:{context.run_id}",
        )
        if result.status == "running":
            FIELDWORK_OUTCOME.set(context, FieldworkOutcome("running"))
            return go_to(WatchFieldwork, input)

        outcome = FieldworkOutcome(result.status, result.response_count)
        FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Reconcile an uncertain panel service start by ending any work it created."
class RecoverStart(Step[FieldworkInput]):
    def execute(self, context: Context, input: FieldworkInput) -> StepDecision:
        return go_to(StopFieldwork, STOP_REQUEST.get(context) or StopRequest("start_error"))


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Wait for a stop request or check the panel service for a terminal result."
class WatchFieldwork(Step[FieldworkInput]):
    def __init__(self, panel: PanelService, poll: timedelta) -> None:
        self.panel = panel
        self.poll = poll

    def get_step_options(self) -> StepOptions:
        return PANEL_CALL_OPTIONS.on_execute_failure_proceed_to(ResumeWatch)

    def wait_for(self, context: Context, input: FieldworkInput) -> Wait:
        return Wait.any_of(STOP_SIGNALS.for_one(), Timer.by_duration(self.poll))

    async def execute(self, context: AsyncContext, input: FieldworkInput) -> StepDecision:
        requests = STOP_SIGNALS.results(context)
        if requests:
            return go_to(StopFieldwork, requests[0])
        pending_stop = STOP_REQUEST.get(context)
        if pending_stop is not None:
            return go_to(StopFieldwork, pending_stop)

        result = await self.panel.status(input.fieldwork_number)
        if result.status == "running":
            return go_to(WatchFieldwork, input)

        outcome = FieldworkOutcome(result.status, result.response_count)
        FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Rearm the wait after a panel service read fails."
class ResumeWatch(Step[FieldworkInput]):
    def execute(self, context: Context, input: FieldworkInput) -> StepDecision:
        return go_to(WatchFieldwork, input)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"End respondent payments and record the panel service's terminal status."
class StopFieldwork(Step[StopRequest]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def get_step_options(self) -> StepOptions:
        return PANEL_CALL_OPTIONS.on_execute_failure_proceed_to(ResumeStop)

    async def execute(self, context: AsyncContext, input: StopRequest) -> StepDecision:
        request = FIELDWORK_REQUEST.get(context)
        result = await self.panel.stop(request.fieldwork_number)
        if result.status == "running":
            return go_to(ResumeStop, input)

        if result.status == "stopped":
            status = "failed" if input.reason == "start_error" else "stopped"
            outcome = FieldworkOutcome(status, reason=input.reason, stopped_by=input.study_run_id)
        else:
            outcome = FieldworkOutcome(result.status, result.response_count)
        FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Retry cleanup while the fieldwork run still owns its number."
class ResumeStop(Step[StopRequest]):
    def wait_for(self, context: Context, input: StopRequest) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=15)))

    def execute(self, context: Context, input: StopRequest) -> StepDecision:
        return go_to(StopFieldwork, input)


class Fieldwork(Flow[FieldworkInput]):
    def __init__(self, panel: PanelService, poll: timedelta) -> None:
        self.start = StartFieldwork(panel)
        self.recover_start = RecoverStart()
        self.watch = WatchFieldwork(panel, poll)
        self.resume_watch = ResumeWatch()
        self.stop = StopFieldwork(panel)
        self.resume_stop = ResumeStop()

    def get_steps(self) -> StepList[FieldworkInput]:
        return StepList.start_step(self.start).other_steps(
            self.recover_start, self.watch, self.resume_watch, self.stop, self.resume_stop
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            FIELDWORK_REQUEST, FIELDWORK_OUTCOME, STOP_REQUEST, STOP_SIGNALS
        )

    @rpc
    def read_fieldwork(self, context: Context) -> RPCResult[FieldworkView]:
        return RPCResult(FieldworkView(
            FIELDWORK_REQUEST.get(context), FIELDWORK_OUTCOME.get(context),
            STOP_REQUEST.get(context),
        ))

    @rpc(lock_attributes=(STOP_REQUEST.lock(),))
    def request_stop(self, context: Context, input: StopRequest) -> RPCResult[StopRequest]:
        existing = STOP_REQUEST.get(context)
        if existing is not None:
            return RPCResult(existing)
        STOP_REQUEST.set(context, input)
        STOP_SIGNALS.publish(context, input)
        return RPCResult(input)

    def handle_timeout(self, context: Context) -> StepDecision:
        STOP_SIGNALS.publish(context, StopRequest("deadline"))
        return dead_end()

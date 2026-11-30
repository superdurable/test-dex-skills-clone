"""FieldworkFlow: one fieldwork on one panel, tracked by its fieldwork number (= Flow ID)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowTimeoutPolicy, IdReusePolicy,
    PersistenceSchema, RPCResult, Step, StepDecision, StepList, StartFlowOptions, Timer,
    Wait, force_complete, go_to, graceful_complete, rpc,
)

from .common import FIELDWORK_LIMIT, FIELDWORK_POLL_SECONDS, Deps, PanelService


@dataclass(frozen=True)
class FieldworkInput:
    fieldwork_number: str
    panel_id: str
    questionnaire: str
    parent_study_flow_id: str = ""  # empty when started directly by another team


@dataclass(frozen=True)
class FieldworkResult:
    fieldwork_number: str
    status: str  # completed | failed | stopped
    response_count: int = 0
    detail: str = ""


@dataclass(frozen=True)
class FieldworkReport:
    """What a fieldwork tells its study when it ends."""

    fieldwork_number: str
    run_id: str
    status: str
    response_count: int = 0


@dataclass(frozen=True)
class PollInput:
    input: FieldworkInput
    stop_requested: bool = False


@dataclass(frozen=True)
class EndedInput:
    input: FieldworkInput
    result: FieldworkResult


PANEL_ID = Attribute("panel-id", str)
QUESTIONNAIRE = Attribute("questionnaire", str)
PARENT_STUDY = Attribute("parent-study", str)
STATUS = Attribute("fieldwork-status", str)  # running | completed | failed | stopped
RESPONSE_COUNT = Attribute("response-count", int)
DETAIL = Attribute("fieldwork-detail", str)
STOP_REQUESTS = Channel("stop-requests", str)


def fieldwork_start_options(inp: FieldworkInput, request_id: str) -> StartFlowOptions:
    """Every starter uses these options: 30-day limit, restart allowed once ended."""
    return StartFlowOptions(
        timeout=FIELDWORK_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,  # handler stops the panel fieldwork
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        ignore_already_started=True,
        request_id=request_id,
    ).with_attribute(PANEL_ID, inp.panel_id).with_attribute(
        QUESTIONNAIRE, inp.questionnaire).with_attribute(
        PARENT_STUDY, inp.parent_study_flow_id).with_attribute(STATUS, "running")


def _result(number: str, data: dict) -> FieldworkResult:
    status = data["status"]
    return FieldworkResult(number, status, int(data.get("response_count") or 0))


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start the fieldwork on the panel, once per run."
class StartFieldwork(Step[FieldworkInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkInput
    ) -> StepDecision:
        panel = PanelService(self._deps.panel_base_url)
        # Same reference on every retry of this run; a later run (retry) gets a new one.
        await panel.start(f"{context.flow_id}:{context.run_id}", input.fieldwork_number,
                          input.panel_id, input.questionnaire)
        return go_to(PollFieldwork, PollInput(input))


# dex:group group-id:poll group-label:"Fieldwork"
# dex:explanation text:"Wait for a stop request or the poll timer, then read the panel status."
class PollFieldwork(Step[PollInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps

    def wait_for(self, context: Context, input: PollInput) -> Wait:
        return Wait.any_of(STOP_REQUESTS.for_one(),
                           Timer.by_duration(timedelta(seconds=FIELDWORK_POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PollInput
    ) -> StepDecision:
        panel = PanelService(self._deps.panel_base_url)
        number = input.input.fieldwork_number
        stop = input.stop_requested or not context.has_timer_fired()
        if stop:
            await panel.stop(number)  # idempotent at the panel service
        data = await panel.status(number)
        if data["status"] == "running":
            return go_to(PollFieldwork, PollInput(input.input, stop))
        result = _result(number, data)
        STATUS.set(context, result.status)
        RESPONSE_COUNT.set(context, result.response_count)
        return go_to(ReportOutcome, EndedInput(input.input, result))


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Tell the owning study how the fieldwork ended."
class ReportOutcome(Step[EndedInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: EndedInput
    ) -> StepDecision:
        parent = input.input.parent_study_flow_id
        if parent:
            report = FieldworkReport(input.result.fieldwork_number, context.run_id,
                                     input.result.status, input.result.response_count)
            try:
                await self._deps.client.invoke_rpc(
                    self._deps.study_flow.record_fieldwork_outcome, parent, report,
                    options=_rpc_options(f"report:{context.flow_id}:{context.run_id}"))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                pass  # study already closed; nothing to tell
        return graceful_complete(input.result)


def _rpc_options(request_id: str):
    from dex import RPCInvokeOptions
    return RPCInvokeOptions(request_id=request_id)


class FieldworkFlow(Flow[FieldworkInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps
        self.start_fieldwork = StartFieldwork(deps)
        self.poll_fieldwork = PollFieldwork(deps)
        self.report_outcome = ReportOutcome(deps)

    def get_steps(self) -> StepList[FieldworkInput]:
        return StepList.start_step(self.start_fieldwork).other_steps(
            self.poll_fieldwork, self.report_outcome)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PANEL_ID, QUESTIONNAIRE, PARENT_STUDY, STATUS,
                                    RESPONSE_COUNT, DETAIL, STOP_REQUESTS)

    @rpc(timeout=timedelta(seconds=10))
    def stop_fieldwork(self, context: Context, reason: str) -> RPCResult[str]:
        """Ask the running fieldwork to stop; the polling Step stops it at the panel."""
        STOP_REQUESTS.publish(context, reason or "stop")
        return RPCResult("stop requested")

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """30 days passed: stop the fieldwork at the panel and end with what it has."""
        panel = PanelService(self._deps.panel_base_url)
        number = context.flow_id
        await panel.stop(number)
        data = await panel.status(number)
        result = _result(number, data)
        STATUS.set(context, result.status)
        RESPONSE_COUNT.set(context, result.response_count)
        DETAIL.set(context, "ended by the 30-day limit")
        return force_complete(FieldworkResult(number, result.status, result.response_count,
                                              "ended by the 30-day limit"))

"""One fieldwork on one panel: its own top-level job, identified by its fieldwork number (Flow ID)."""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, AsyncContext, Channel, Context, Flow, FlowTimeoutPolicy, IdReusePolicy,
    PersistenceSchema, RPCResult, StartFlowOptions, Step, StepDecision, StepList, Timer,
    Wait, force_complete, go_to, graceful_complete, rpc,
)

from .panel import PanelService

FIELDWORK_MAX_DURATION = timedelta(days=30)
POLL_SECONDS = int(os.environ.get("FIELDWORK_POLL_SECONDS", "5"))


@dataclass(frozen=True)
class FieldworkRequest:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class FieldworkResult:
    # completed | failed | stopped | timed_out
    status: str
    response_count: int = 0


FW_REQUEST = Attribute("fieldwork-request", FieldworkRequest)
FW_RESULT = Attribute("fieldwork-result", FieldworkResult)
STOP_REQUESTS = Channel("stop-requests", str)


def fieldwork_start_options(request_id: str) -> StartFlowOptions:
    """Every starter of fieldwork (a study or another team) must use these options.

    - 30-day limit enforced by the Flow timeout (handler stops the panel's payments)
    - a closed fieldwork number can be started again; a running one is never replaced
    - the request ID makes a retried start return the same run
    """
    return StartFlowOptions(
        timeout=FIELDWORK_MAX_DURATION,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        ignore_already_started=True,
        request_id=request_id,
    )


def result_from_panel(answer: dict) -> FieldworkResult | None:
    status = answer.get("status")
    if status == "completed":
        return FieldworkResult("completed", int(answer.get("response_count", 0)))
    if status == "failed":
        return FieldworkResult("failed")
    if status == "stopped":
        return FieldworkResult("stopped")
    return None  # running


class StartFieldwork(Step[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        # The reference is stable across retries of this run, and new for a later run of the
        # same fieldwork number (which must start the fieldwork again).
        reference = f"{context.flow_id}:{context.run_id}"
        await self.panel.start(reference, input.fieldwork_number, input.panel_id, input.questionnaire)
        return go_to(PollFieldwork, input)


class PollFieldwork(Step[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.any_of(STOP_REQUESTS.for_one(), Timer.by_duration(timedelta(seconds=POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        if not context.has_timer_fired() and STOP_REQUESTS.results(context):
            await self.panel.stop(input.fieldwork_number)  # ends payments; no-op if already ended
        result = result_from_panel(await self.panel.status(input.fieldwork_number))
        if result is None:
            return go_to(PollFieldwork, input)
        FW_RESULT.set(context, result)
        return graceful_complete(result)


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel
        self.start_fieldwork = StartFieldwork(panel)
        self.poll_fieldwork = PollFieldwork(panel)

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.start_fieldwork).other_steps(self.poll_fieldwork)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(FW_REQUEST, FW_RESULT, STOP_REQUESTS)

    @rpc(timeout=timedelta(seconds=10))
    def stop_fieldwork(self, context: Context) -> RPCResult[str]:
        """Ask this fieldwork to stop; the panel is stopped by the poll step (or after start)."""
        STOP_REQUESTS.publish(context, "stop")
        return RPCResult("stop requested")

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """30 days passed: stop the panel's fieldwork so that it ends on its own."""
        request = FW_REQUEST.get(context)
        number = request.fieldwork_number if request else context.flow_id
        await self.panel.stop(number)
        answer = result_from_panel(await self.panel.status(number))
        if answer is None or answer.status == "stopped":
            answer = FieldworkResult("timed_out")
        FW_RESULT.set(context, answer)
        return force_complete(answer)

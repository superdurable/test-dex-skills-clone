"""Fieldwork on one panel: a top-level job with its own fieldwork number (= Flow ID)."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Context,
    Flow,
    FlowTimeoutPolicy,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    StartFlowOptions,
    force_complete,
    go_to,
    graceful_complete,
)

from survey.services import PanelService

FIELDWORK_LIMIT = timedelta(days=30)
POLL_INTERVAL = timedelta(minutes=1)
PANEL_CALL_TIMEOUT = timedelta(seconds=20)

COMPLETED = "completed"
FAILED = "failed"
STOPPED = "stopped"


@dataclass(frozen=True)
class FieldworkRequest:
    fieldwork_number: str
    panel_id: str
    questionnaire: str
    study_number: str = ""  # empty when other teams start fieldwork directly


@dataclass(frozen=True)
class FieldworkOutcome:
    """status is "completed" (response_count set) or "failed" (failure_reason set)."""

    fieldwork_number: str
    panel_id: str
    status: str
    response_count: int = 0
    failure_reason: str = ""


FIELDWORK_OUTCOME = Attribute("fieldwork-outcome", FieldworkOutcome)

# Reports an outcome to the owning study (invokes the study's RPC). Injected.
OutcomeReporter = Callable[[str, FieldworkOutcome], Awaitable[None]]


# dex:group group-id:collect group-label:"Collect responses"
# dex:explanation text:"Poll the panel service until fieldwork finishes, then record the response count."
class CollectPanelResponses(Step[FieldworkRequest]):
    def __init__(self, panels: PanelService) -> None:
        self.panels = panels

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=FIELDWORK_LIMIT + timedelta(days=1),
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(
                maximum_attempts=3,
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                total_duration=FIELDWORK_LIMIT,
            ),
        ).on_execute_failure_proceed_to(RecordFieldworkFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        while True:
            if context.is_cancellation_requested():
                return graceful_complete(None)
            progress = await asyncio.wait_for(
                self.panels.get_fieldwork_progress(input.panel_id, input.fieldwork_number),
                PANEL_CALL_TIMEOUT.total_seconds(),
            )
            if progress.finished:
                outcome = FieldworkOutcome(
                    input.fieldwork_number, input.panel_id, COMPLETED, progress.response_count
                )
                FIELDWORK_OUTCOME.set(context, outcome)
                return go_to(ReportFieldworkOutcome, input)
            await context.heartbeat(None)
            await asyncio.sleep(POLL_INTERVAL.total_seconds())


# dex:group group-id:collect group-label:"Collect responses"
# dex:explanation text:"Record that fieldwork failed after the panel service kept failing."
class RecordFieldworkFailure(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        failure = context.recovery_error
        reason = failure.detail if failure is not None else "fieldwork failed"
        FIELDWORK_OUTCOME.set(
            context, FieldworkOutcome(input.fieldwork_number, input.panel_id, FAILED, 0, reason)
        )
        return go_to(ReportFieldworkOutcome, input)


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Tell the owning study how this fieldwork ended; the outcome is already committed."
class ReportFieldworkOutcome(Step[FieldworkRequest]):
    def __init__(self, report: OutcomeReporter) -> None:
        self.report = report

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=1)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        outcome = FIELDWORK_OUTCOME.get(context)
        if input.study_number and outcome is not None:
            await self.report(input.study_number, outcome)
        return graceful_complete(outcome)


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self, panels: PanelService, report: OutcomeReporter) -> None:
        self.collect = CollectPanelResponses(panels)
        self.record_failure = RecordFieldworkFailure()
        self.report_step = ReportFieldworkOutcome(report)

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.collect).other_steps(self.record_failure, self.report_step)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(FIELDWORK_OUTCOME)

    # Flow timeout (30 days, see start_fieldwork): record the failure and end the Flow.
    # The handler sends no report; the owning study reconciles from the stored outcome.
    def handle_timeout(self, context: Context) -> StepDecision:
        number = context.flow_id
        outcome = FIELDWORK_OUTCOME.get(context)
        if outcome is None:
            outcome = FieldworkOutcome(number, "", FAILED, 0, "fieldwork ended after 30 days")
            FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


async def start_fieldwork(client: AsyncClient, flow: FieldworkFlow, request: FieldworkRequest) -> str:
    """The one way to start fieldwork (studies and other teams): stable ID, 30-day limit."""
    options = StartFlowOptions(
        request_id=f"start-{request.fieldwork_number}",
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
        timeout=FIELDWORK_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
    )
    return await client.start_flow(flow, request.fieldwork_number, request, options)


async def retry_fieldwork(client: AsyncClient, flow: FieldworkFlow, request: FieldworkRequest, attempt: int) -> str:
    """Retry failed fieldwork by its number: a new run of the same Flow ID."""
    options = StartFlowOptions(
        request_id=f"retry-{request.fieldwork_number}-{attempt}",
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        timeout=FIELDWORK_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
    )
    return await client.start_flow(flow, request.fieldwork_number, request, options)

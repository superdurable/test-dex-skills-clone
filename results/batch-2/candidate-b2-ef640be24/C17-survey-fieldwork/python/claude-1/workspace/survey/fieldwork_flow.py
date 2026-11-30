from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Context, Flow,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StartFlowOptions, StepOptions, force_fail, go_to, graceful_complete,
)

from .gateway import Gateway
from .models import (
    OUTCOME_COMPLETED, OUTCOME_FAILED, FieldworkEnd, FieldworkOutcome,
)
from .services import PanelService

@dataclass(frozen=True)
class FieldworkRequest:
    """Start input of one fieldwork job. study_number is empty when started directly."""

    panel: str
    questionnaire: str
    study_number: str = ""


FIELDWORK_MAX_DURATION = timedelta(days=30)

FIELDWORK_REQUEST = Attribute("fieldwork-request", FieldworkRequest)
FIELDWORK_OUTCOME = Attribute("fieldwork-outcome", FieldworkOutcome)


def fieldwork_number(study_number: str, panel: str) -> str:
    """Stable fieldwork number of one panel of a study."""
    return f"fieldwork-{study_number}-{panel}"


@dataclass(frozen=True)
class FieldworkEnded:
    request: FieldworkRequest
    outcome: FieldworkOutcome


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Ask the panel service for the response count of the questionnaire."
class RunFieldwork(Step[FieldworkRequest]):
    def __init__(self, panel_service: PanelService) -> None:
        self.panel_service = panel_service

    def get_step_options(self) -> StepOptions:
        # The 30-day Flow timeout is the deadline; a failure is recorded after 3 attempts.
        return StepOptions(
            execute_method_timeout=timedelta(days=31),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(RecordFieldworkFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        count = await self.panel_service.fetch_response_count(input.panel, input.questionnaire)
        return go_to(
            ReportFieldworkEnd,
            FieldworkEnded(input, FieldworkOutcome(OUTCOME_COMPLETED, count)),
        )


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Record that the fieldwork failed after its retries."
class RecordFieldworkFailure(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "fieldwork failed"
        return go_to(
            ReportFieldworkEnd,
            FieldworkEnded(input, FieldworkOutcome(OUTCOME_FAILED, None, detail)),
        )


# dex:group group-id:run group-label:"Run fieldwork"
# dex:explanation text:"Store the outcome and tell the study, if any, that this fieldwork ended."
class ReportFieldworkEnd(Step[FieldworkEnded]):
    def __init__(self, gateway: Gateway) -> None:
        self.gateway = gateway

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkEnded
    ) -> StepDecision:
        FIELDWORK_OUTCOME.set(context, input.outcome)
        study_number = input.request.study_number
        if study_number:
            report = FieldworkEnd(
                panel=input.request.panel,
                fieldwork_number=context.flow_id,
                state=input.outcome.state,
                response_count=input.outcome.response_count,
                detail=input.outcome.detail,
            )
            assert self.gateway.client is not None
            try:
                # Idempotent for the study: it keeps the latest report per panel.
                await self.gateway.client.invoke_rpc(
                    self.gateway.study_flow.report_fieldwork_end, study_number, report
                )
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                pass  # the study is already closed, nobody is waiting for this end
        return graceful_complete(input.outcome)


class FieldworkFlow(Flow[FieldworkRequest]):
    """One fieldwork job on one panel. The Flow ID is the fieldwork number."""

    def __init__(self, gateway: Gateway, panel_service: PanelService) -> None:
        self.run_fieldwork = RunFieldwork(panel_service)
        self.record_fieldwork_failure = RecordFieldworkFailure()
        self.report_fieldwork_end = ReportFieldworkEnd(gateway)

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.run_fieldwork).other_steps(
            self.record_fieldwork_failure, self.report_fieldwork_end
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(FIELDWORK_REQUEST, FIELDWORK_OUTCOME)

    def handle_timeout(self, context: Context) -> StepDecision:
        request = FIELDWORK_REQUEST.get(context)
        if request is None:
            return force_fail("fieldwork timed out without a request")
        outcome = FieldworkOutcome(
            OUTCOME_FAILED, None, f"fieldwork reached the {FIELDWORK_MAX_DURATION.days}-day limit"
        )
        return go_to(ReportFieldworkEnd, FieldworkEnded(request, outcome)).with_canceling_steps(
            RunFieldwork
        )


async def start_fieldwork(
    client: AsyncClient,
    flow: FieldworkFlow,
    number: str,
    request: FieldworkRequest,
    *,
    request_id: str | None = None,
    allow_restart: bool = False,
) -> str:
    """The only way to start fieldwork: it applies the 30-day limit to every start.

    A repeated call with the same request_id attaches to the run already started.
    """
    options = StartFlowOptions(
        timeout=FIELDWORK_MAX_DURATION,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        request_id=request_id or f"start-{number}",
        ignore_already_started=True,
        id_reuse_policy=(
            IdReusePolicy.ALLOW_IF_NOT_RUNNING
            if allow_restart
            else IdReusePolicy.DISALLOW
        ),
    ).with_attribute(FIELDWORK_REQUEST, request)
    return await client.start_flow(flow, number, request, options)

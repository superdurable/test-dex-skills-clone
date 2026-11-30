"""FieldworkFlow: fieldwork on one panel, a top-level Flow whose Flow ID is its fieldwork number.

The fieldwork team looks it up, retries it, and stops it by that number.
"""

from __future__ import annotations

from datetime import timedelta
from typing import TYPE_CHECKING, Callable

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    AttributeIndex,
    Context,
    Flow,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IndexType,
    PersistenceSchema,
    RetryPolicy,
    RPCInvokeOptions,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

from survey_fieldwork.panel_service import (
    PANEL_STATUS_COMPLETED,
    PANEL_STATUS_RUNNING,
    PanelService,
)
from survey_fieldwork.survey_models import (
    FieldworkReport,
    FieldworkRequest,
    FieldworkResult,
    PendingFieldworkReport,
    StopFieldworkRequest,
)
from survey_fieldwork.survey_models import fieldwork_assignment_key as assignment_key_of

if TYPE_CHECKING:
    from survey_fieldwork.survey_study_flow import SurveyStudyFlow

# Search index keys of the two indexed fieldwork Attributes.
RESPONSE_COUNT_INDEX_KEY = "int1"
ASSIGNMENT_KEY_INDEX_KEY = "keyword1"
STOP_SOURCE_INDEX_KEY = "keyword2"

# The committed response count of a completed fieldwork. It is indexed, so a study reads the
# count of the exact run it claimed through search.
# dex:indexed-attribute attribute-key:fieldworkResponseCount index-key:int1 index-type:int value-type:int64 description:"Response count of a completed fieldwork run"
fieldwork_response_count = Attribute(
    "fieldworkResponseCount", int, index=AttributeIndex(IndexType.INT, RESPONSE_COUNT_INDEX_KEY)
)
# The fieldwork's business identity, written by the first Step. It is indexed, so a study checks
# the exact run before it claims a run that another start created.
# dex:indexed-attribute attribute-key:fieldworkAssignmentKey index-key:keyword1 index-type:keyword value-type:string description:"Business identity of the fieldwork request"
fieldwork_assignment_key = Attribute(
    "fieldworkAssignmentKey", str, index=AttributeIndex(IndexType.KEYWORD, ASSIGNMENT_KEY_INDEX_KEY)
)
# The stop Request ID of the study that stopped this run. It is indexed, so a retried close still
# finds the runs it stopped by run ID.
# dex:indexed-attribute attribute-key:fieldworkStopSource index-key:keyword2 index-type:keyword value-type:string description:"Stop Request ID of the study that stopped this run"
fieldwork_stop_source = Attribute(
    "fieldworkStopSource", str, index=AttributeIndex(IndexType.KEYWORD, STOP_SOURCE_INDEX_KEY)
)


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Record this run's business identity so a study can check it before it claims the run."
class RecordFieldworkAssignment(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        # dex-python-sdk 1.45.17 does not index Attribute values passed at start, so the first
        # Step writes the key.
        fieldwork_assignment_key.set(context, assignment_key_of(input))
        return go_to(RunFieldwork, input)


# Fieldwork runs for days to weeks; its status is looked up this often.
PANEL_STATUS_CHECK_INTERVAL = timedelta(hours=6)


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Start the panel's fieldwork at the panel service, with this run as the start reference."
class RunFieldwork(Step[FieldworkRequest]):
    def __init__(self, panels: PanelService) -> None:
        self.panels = panels

    def get_step_options(self) -> StepOptions:
        # After the last attempt the fieldwork Flow fails.
        return StepOptions(
            execute_retry=RetryPolicy(initial_interval=timedelta(minutes=1), maximum_attempts=5),
        )

    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        # One reference per run: a retried Execute starts once, a retried run starts again.
        self.panels.start_fieldwork(input, f"{context.flow_id}/{context.run_id}")
        return go_to(WatchPanelFieldwork, input)


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"After a durable pause, look up the panel fieldwork's status; commit the count when it has ended."
class WatchPanelFieldwork(Step[FieldworkRequest]):
    def __init__(self, panels: PanelService) -> None:
        self.panels = panels

    def get_step_options(self) -> StepOptions:
        # SYNC stores the count before the report.
        return StepOptions(
            execute_retry=RetryPolicy(initial_interval=timedelta(minutes=1), maximum_attempts=5),
            execute_durability=StepDurability.SYNC,
        )

    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.until(Timer.by_duration(PANEL_STATUS_CHECK_INTERVAL))

    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        panel = self.panels.read_fieldwork_status(input.fieldwork_number)
        if panel.status == PANEL_STATUS_RUNNING:
            return go_to(WatchPanelFieldwork, input)
        if panel.status != PANEL_STATUS_COMPLETED or panel.response_count is None:
            return force_fail(f"panel fieldwork {panel.status}")
        fieldwork_response_count.set(context, panel.response_count)
        result = FieldworkResult(input.fieldwork_number, input.panel_id, panel.response_count)
        return go_to(ReportFieldworkResult, PendingFieldworkReport(result, input.study_flow_id))


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Report the response count to the study that started this fieldwork, then end with it."
class ReportFieldworkResult(Step[PendingFieldworkReport]):
    def __init__(
        self,
        client_provider: Callable[[], AsyncClient],
        study_flow_provider: Callable[[], SurveyStudyFlow],
    ) -> None:
        self.client_provider = client_provider
        self.study_flow_provider = study_flow_provider

    def get_step_options(self) -> StepOptions:
        # Keeps the report SYNC, like the Step that stores the count.
        return StepOptions(execute_durability=StepDurability.SYNC)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PendingFieldworkReport
    ) -> StepDecision:
        if not input.study_flow_id:
            return graceful_complete(input.result)
        # This run has not completed yet, so the study treats the report as a cache and a wake-up.
        report = FieldworkReport(
            input.result.fieldwork_number, context.run_id, input.result.response_count
        )
        try:
            await self.client_provider().invoke_rpc(
                self.study_flow_provider().record_fieldwork_result,
                input.study_flow_id,
                report,
                # Stable per fieldwork run, so a retried report changes the study once.
                options=RPCInvokeOptions(request_id=f"report:{context.flow_id}:{context.run_id}"),
            )
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            # A closed or closing study ends the attempts; the count stays readable through the Client.
            pass
        return graceful_complete(input.result)


# dex:group group-id:stop group-label:"Stopped by the study"
# dex:explanation text:"Stop the panel fieldwork so it stops paying, then end this run because the study stopped it."
class EndStoppedFieldwork(Step[str]):
    def __init__(self, panels: PanelService) -> None:
        self.panels = panels

    def execute(self, context: Context, input: str) -> StepDecision:
        # A stop of fieldwork that already ended changes nothing, so a retry is safe.
        self.panels.stop_fieldwork(context.flow_id)
        return force_fail(f"stopped: {input}")


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(
        self,
        panels: PanelService,
        client_provider: Callable[[], AsyncClient],
        study_flow_provider: Callable[[], SurveyStudyFlow],
    ) -> None:
        self.record_fieldwork_assignment = RecordFieldworkAssignment()
        self.run_fieldwork = RunFieldwork(panels)
        self.watch_panel_fieldwork = WatchPanelFieldwork(panels)
        self.report_fieldwork_result = ReportFieldworkResult(client_provider, study_flow_provider)
        self.end_stopped_fieldwork = EndStoppedFieldwork(panels)

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.record_fieldwork_assignment).other_steps(
            self.run_fieldwork,
            self.watch_panel_fieldwork,
            self.report_fieldwork_result,
            self.end_stopped_fieldwork,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            fieldwork_response_count, fieldwork_assignment_key, fieldwork_stop_source
        )

    @rpc()
    def stop_fieldwork_run(self, context: Context, request: StopFieldworkRequest) -> RPCResult[bool]:
        """Ends this run through its own Steps when ``request.run_id`` names it.

        Returns True when it stopped this run, and False for a request meant for another run of
        the same fieldwork number, which it leaves untouched.
        """
        if context.run_id != request.run_id:
            return RPCResult(False)
        # Committed with the stop, so the study can tell this stop from an independent failure.
        fieldwork_stop_source.set(context, request.stop_source)
        return RPCResult(
            True,
            next_steps=(StepMovement.of(EndStoppedFieldwork, request.reason),),
            canceling_steps=(
                RecordFieldworkAssignment,
                RunFieldwork,
                WatchPanelFieldwork,
                ReportFieldworkResult,
            ),
        )

"""SurveyStudyFlow: start fieldwork on every panel as a top-level Flow named by its fieldwork number.

A full study waits for all of them; a quick study closes at half (rounded up) and stops the
fieldwork still going.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any, Callable

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    ChannelMap,
    Context,
    Flow,
    FlowAlreadyStartedError,
    FlowStatus,
    IdReusePolicy,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_complete,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from survey_fieldwork.fieldwork_client import (
    ClaimedRunNotVisibleError,
    claim_existing_run,
    classify_stop_list_run,
    reconcile_fieldwork,
    start_fieldwork_run,
    stop_fieldwork_run,
    stopped_at_close_record,
)
from survey_fieldwork.fieldwork_flow import FieldworkFlow
from survey_fieldwork.survey_models import (
    FIELDWORK_PENDING,
    FIELDWORK_REJECTED,
    FIELDWORK_STARTED,
    FIELDWORK_STOPPED_AT_CLOSE,
    FIELDWORK_STOPPING,
    MAX_PANELS,
    MIN_PANELS,
    AdmissionWait,
    EndedPanel,
    FieldworkEndObservation,
    FieldworkRecord,
    FieldworkReport,
    FieldworkRequest,
    FieldworkStartResult,
    FieldworkStopItem,
    FieldworkStopList,
    QuorumWait,
    StudyReport,
    SurveyStudy,
    TrackedFieldwork,
    TrackingIntervals,
    fieldwork_requests,
    fieldwork_start_request_id,
    fieldwork_stop_source,
    quorum_of,
)

study_report = Attribute("studyReport", StudyReport)
# One record per fieldwork, keyed by fieldwork number.
fieldwork_records = AttributeMap("fieldworkRecords", FieldworkRecord)
# Serializes every write to fieldwork_records; it stores no value.
fieldwork_records_lock = Attribute("fieldworkRecordsLock", bool)
# One message per start decision: True when a run was claimed.
fieldwork_admitted = Channel("fieldworkAdmitted", bool)
# One message, the fieldwork number, when a claimed run is confirmed ended.
fieldwork_ended = Channel("fieldworkEnded", str)
# Wakes the Step that tracks a fieldwork when its report arrives.
fieldwork_reported = ChannelMap("fieldworkReported", bool)

RECORDS_LOCKED = StepOptions(
    execute_lock_attributes=(fieldwork_records_lock.lock(),),
    execute_load_attribute_maps=(fieldwork_records,),
)
# Loads the records without the lock, for Steps that make Client calls.
RECORDS_LOADED = StepOptions(execute_load_attribute_maps=(fieldwork_records,))


def build_closed_report(context: Context) -> StudyReport:
    """Writes and returns the final report from the records."""
    report = study_report.get(context)
    if report is None:
        raise RuntimeError("study report is missing")
    ended: list[EndedPanel] = []
    stopped: list[str] = []
    rejected: list[str] = []
    for number in sorted(fieldwork_records.get_all_instance_keys(context)):
        record = fieldwork_records.get(context, number)
        if record is None:
            continue
        if record.status == FIELDWORK_REJECTED:
            rejected.append(number)
        elif record.status == FIELDWORK_STOPPED_AT_CLOSE:
            stopped.append(number)
        else:
            ended.append(
                EndedPanel(
                    panel_id=record.panel_id,
                    fieldwork_number=number,
                    status=record.status,
                    failed=record.status != FlowStatus.COMPLETED.value,
                    response_count=record.response_count,
                )
            )
    report = replace(
        report,
        closed=True,
        ended_panels=ended,
        stopped_fieldwork_numbers=stopped,
        rejected_fieldwork_numbers=rejected,
    )
    study_report.set(context, report)
    return report


# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Open the report, register every fieldwork number as pending, and start fieldwork on every panel."
class StartSurveyStudy(Step[SurveyStudy]):
    def get_step_options(self) -> StepOptions:
        # Takes the records lock, so registration never races a start or a report.
        return StepOptions(execute_lock_attributes=(fieldwork_records_lock.lock(),))

    def execute(self, context: Context, input: SurveyStudy) -> StepDecision:
        if not MIN_PANELS <= len(input.panel_ids) <= MAX_PANELS:
            return force_fail(f"a study needs {MIN_PANELS} to {MAX_PANELS} panels")
        if len(set(input.panel_ids)) != len(input.panel_ids):
            return force_fail("duplicate panel")
        study_report.set(context, StudyReport(input.study_number, input.kind))
        movements: list[StepMovement[Any]] = [
            StepMovement.of(AwaitFieldworkAdmissions, AdmissionWait(input.kind, len(input.panel_ids)))
        ]
        for request in fieldwork_requests(context.flow_id, input):
            fieldwork_records.set(
                context, request.fieldwork_number, FieldworkRecord(request.panel_id, FIELDWORK_PENDING)
            )
            movements.append(StepMovement.of(StartFieldwork, request))
        return go_to_many(*movements)


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Start the panel's fieldwork as a top-level Flow named by its fieldwork number, holding no lock."
class StartFieldwork(Step[FieldworkRequest]):
    def __init__(
        self, fieldwork: FieldworkFlow, client_provider: Callable[[], AsyncClient]
    ) -> None:
        self.fieldwork = fieldwork
        self.client_provider = client_provider

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        # No lock: the report RPC takes the records lock, so Client calls run outside it.
        client = self.client_provider()
        try:
            # A retried Execute sends the same Request ID, so Dex returns the run it already started.
            run_id = await start_fieldwork_run(
                client,
                self.fieldwork,
                input,
                fieldwork_start_request_id(input),
                IdReusePolicy.DISALLOW,
            )
        except FlowAlreadyStartedError:
            # Another start created this number; track it only when its business identity matches.
            run_id = await claim_existing_run(client, input)
        return go_to(ClaimFieldwork, FieldworkStartResult(input, run_id))


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Under the records lock, record the claimed run or the rejected admission once."
class ClaimFieldwork(Step[FieldworkStartResult]):
    def get_step_options(self) -> StepOptions:
        # Takes the records lock, so the claim never races a report or the close.
        return RECORDS_LOCKED

    def execute(self, context: Context, result: FieldworkStartResult) -> StepDecision:
        input, run_id = result.request, result.run_id
        record = fieldwork_records.get(context, input.fieldwork_number)
        # Recheck the record: only a pending start is decided, so each start counts once.
        if record is None or record.status != FIELDWORK_PENDING:
            return graceful_complete()
        if not run_id:
            fieldwork_records.set(
                context, input.fieldwork_number, replace(record, status=FIELDWORK_REJECTED)
            )
            fieldwork_admitted.publish(context, False)
            return graceful_complete()
        fieldwork_records.set(
            context,
            input.fieldwork_number,
            replace(record, status=FIELDWORK_STARTED, run_id=run_id),
        )
        fieldwork_admitted.publish(context, True)
        return go_to(AwaitFieldwork, TrackedFieldwork(input.fieldwork_number, run_id))


# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Wait until every panel's start is decided, then set how many ended fieldwork close the study."
class AwaitFieldworkAdmissions(Step[AdmissionWait]):
    def get_step_options(self) -> StepOptions:
        # Takes the records lock and loads the records to count the claimed runs.
        return RECORDS_LOCKED

    def wait_for(self, context: Context, input: AdmissionWait) -> Wait:
        return Wait.until(fieldwork_admitted.for_n(input.panel_count))

    def execute(self, context: Context, input: AdmissionWait) -> StepDecision:
        admitted = 0
        for number in fieldwork_records.get_all_instance_keys(context):
            record = fieldwork_records.get(context, number)
            if record is not None and record.status != FIELDWORK_REJECTED:
                admitted += 1
        # Rejected admissions never count toward the quorum.
        needed = admitted
        if input.kind == "quick":
            needed = min(quorum_of(input.panel_count), admitted)
        if needed == 0:
            return force_complete(build_closed_report(context))
        return go_to(CloseSurveyStudy, QuorumWait(needed))


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Read the claimed fieldwork run on a report or at each interval, holding no lock, until it has ended."
class AwaitFieldwork(Step[TrackedFieldwork]):
    def __init__(
        self, client_provider: Callable[[], AsyncClient], intervals: TrackingIntervals
    ) -> None:
        self.client_provider = client_provider
        self.intervals = intervals

    def get_step_options(self) -> StepOptions:
        # Loads the records without the lock; RecordFieldworkEnd rechecks them under it.
        return RECORDS_LOADED

    def wait_for(self, context: Context, input: TrackedFieldwork) -> Wait:
        interval = self.intervals.confirm if input.confirm_soon else self.intervals.reconcile
        return Wait.any_of(
            fieldwork_reported.for_one(input.fieldwork_number), Timer.by_duration(interval)
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TrackedFieldwork
    ) -> StepDecision:
        record = fieldwork_records.get(context, input.fieldwork_number)
        if record is None or record.status != FIELDWORK_STARTED or record.run_id != input.run_id:
            return graceful_complete()
        # Only the claimed run's terminal state ends the record; a report alone never does.
        ended = await reconcile_fieldwork(self.client_provider(), input.fieldwork_number, record)
        if ended.status == FIELDWORK_STARTED:
            return go_to(
                AwaitFieldwork, replace(input, confirm_soon=record.response_count is not None)
            )
        return go_to(
            RecordFieldworkEnd,
            FieldworkEndObservation(input.fieldwork_number, input.run_id, ended),
        )


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Under the records lock, record the claimed run's terminal state once and count it as ended."
class RecordFieldworkEnd(Step[FieldworkEndObservation]):
    def get_step_options(self) -> StepOptions:
        # Takes the same lock as the report RPC and loads the records.
        return RECORDS_LOCKED

    def execute(self, context: Context, input: FieldworkEndObservation) -> StepDecision:
        record = fieldwork_records.get(context, input.fieldwork_number)
        # Recheck under the lock: the close may have taken this run, and each run ends once.
        if record is None or record.status != FIELDWORK_STARTED or record.run_id != input.run_id:
            return graceful_complete()
        ended = input.ended
        if ended.status == FlowStatus.COMPLETED.value and record.response_count is not None:
            # A report committed after the unlocked read still counts.
            ended = replace(ended, response_count=record.response_count)
        fieldwork_records.set(context, input.fieldwork_number, ended)
        fieldwork_ended.publish(context, input.fieldwork_number)
        return graceful_complete()


# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Wait until enough fieldwork has ended, then commit the stop list of every claimed fieldwork not yet ended."
class CloseSurveyStudy(Step[QuorumWait]):
    def get_step_options(self) -> StepOptions:
        # Takes the records lock, so no start or report changes a record while the study closes.
        return RECORDS_LOCKED

    def wait_for(self, context: Context, input: QuorumWait) -> Wait:
        return Wait.until(fieldwork_ended.for_n(input.ended_needed))

    def execute(self, context: Context, input: QuorumWait) -> StepDecision:
        items: list[FieldworkStopItem] = []
        for number in sorted(fieldwork_records.get_all_instance_keys(context)):
            record = fieldwork_records.get(context, number)
            if record is None:
                continue
            if record.status == FIELDWORK_PENDING:
                raise RuntimeError(f"fieldwork {number} has no start decision")
            if record.status != FIELDWORK_STARTED:
                continue
            # Committed before any stop: later reports and end records leave this run to the close.
            items.append(FieldworkStopItem(number, record))
            fieldwork_records.set(context, number, replace(record, status=FIELDWORK_STOPPING))
        if not items:
            return force_complete(build_closed_report(context))
        return go_to(StopRemainingFieldwork, FieldworkStopList(items))


# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Holding no lock, read each run on the stop list and stop it while it still runs."
class StopRemainingFieldwork(Step[FieldworkStopList]):
    def __init__(
        self, fieldwork: FieldworkFlow, client_provider: Callable[[], AsyncClient]
    ) -> None:
        self.fieldwork = fieldwork
        self.client_provider = client_provider

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkStopList
    ) -> StepDecision:
        # No lock: the report RPC takes the records lock, so Client calls run outside it.
        client = self.client_provider()
        outcomes: list[FieldworkStopItem] = []
        for item in input.items:
            number, record = item.fieldwork_number, item.record
            stop_source = fieldwork_stop_source(context.flow_id, record.run_id)
            # Read the claimed run first: stop only that run, and only while it still runs.
            current = await classify_stop_list_run(client, number, record, stop_source)
            if current is None:
                # Still going: stop it so it stops paying respondents. A retried Execute stops it again.
                stopped = await stop_fieldwork_run(
                    client, self.fieldwork, number, record.run_id, stop_source, "quick study closed"
                )
                if stopped:
                    current = stopped_at_close_record(record)
                else:
                    # The claimed run ended meanwhile, perhaps stopped by an earlier attempt: classify it the same way.
                    current = await classify_stop_list_run(client, number, record, stop_source)
                if current is None:
                    raise ClaimedRunNotVisibleError(number)
            outcomes.append(FieldworkStopItem(number, current))
        return go_to(FinishSurveyStudy, FieldworkStopList(outcomes))


# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Under the records lock, record each stopped or ended run on the stop list and close with the report."
class FinishSurveyStudy(Step[FieldworkStopList]):
    def get_step_options(self) -> StepOptions:
        # Takes the records lock, so the outcomes and the report commit together.
        return RECORDS_LOCKED

    def execute(self, context: Context, input: FieldworkStopList) -> StepDecision:
        for item in input.items:
            record = fieldwork_records.get(context, item.fieldwork_number)
            # Recheck: only the run this close put on the stop list takes the outcome.
            if (
                record is None
                or record.status != FIELDWORK_STOPPING
                or record.run_id != item.record.run_id
            ):
                continue
            fieldwork_records.set(context, item.fieldwork_number, item.record)
        # Every claimed fieldwork has ended or was asked to stop; the trackers have nothing left to do.
        return force_complete(build_closed_report(context))


class SurveyStudyFlow(Flow[SurveyStudy]):
    def __init__(
        self,
        fieldwork: FieldworkFlow,
        client_provider: Callable[[], AsyncClient],
        intervals: TrackingIntervals = TrackingIntervals(),
    ) -> None:
        self.start_survey_study = StartSurveyStudy()
        self.start_fieldwork = StartFieldwork(fieldwork, client_provider)
        self.claim_fieldwork = ClaimFieldwork()
        self.await_fieldwork_admissions = AwaitFieldworkAdmissions()
        self.await_fieldwork = AwaitFieldwork(client_provider, intervals)
        self.record_fieldwork_end = RecordFieldworkEnd()
        self.close_survey_study = CloseSurveyStudy()
        self.stop_remaining_fieldwork = StopRemainingFieldwork(fieldwork, client_provider)
        self.finish_survey_study = FinishSurveyStudy()

    def get_steps(self) -> StepList[SurveyStudy]:
        return StepList.start_step(self.start_survey_study).other_steps(
            self.start_fieldwork,
            self.claim_fieldwork,
            self.await_fieldwork_admissions,
            self.await_fieldwork,
            self.record_fieldwork_end,
            self.close_survey_study,
            self.stop_remaining_fieldwork,
            self.finish_survey_study,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            study_report,
            fieldwork_records,
            fieldwork_records_lock,
            fieldwork_admitted,
            fieldwork_ended,
            fieldwork_reported,
        )

    @rpc(
        lock_attributes=(fieldwork_records_lock.lock(),),
        load_attribute_maps=(fieldwork_records,),
    )
    def record_fieldwork_result(self, context: Context, report: FieldworkReport) -> None:
        """Caches the count a claimed run reports and wakes its tracking Step.

        The run has not completed when it reports, so the report never ends the record. A
        report from another run, a repeated report, or one for a number this study does not
        track changes nothing.
        """
        record = fieldwork_records.get(context, report.fieldwork_number)
        if (
            record is None
            or record.status != FIELDWORK_STARTED
            or record.run_id != report.run_id
            or record.response_count is not None
        ):
            return
        fieldwork_records.set(
            context, report.fieldwork_number, replace(record, response_count=report.response_count)
        )
        fieldwork_reported.publish(context, report.fieldwork_number, True)

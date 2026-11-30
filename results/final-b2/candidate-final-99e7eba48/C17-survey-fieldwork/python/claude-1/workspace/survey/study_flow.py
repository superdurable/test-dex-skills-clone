"""A study: starts fieldwork on every panel, closes by kind, and publishes a report."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    StopFlowOptions,
    StopType,
    Timer,
    Wait,
    force_complete,
    force_fail,
    go_to,
    rpc,
)

from survey.fieldwork_flow import (
    COMPLETED,
    FAILED,
    FIELDWORK_OUTCOME,
    STOPPED,
    FieldworkOutcome,
    FieldworkRequest,
)

FULL = "full"
QUICK = "quick"
MIN_PANELS = 2
MAX_PANELS = 500
RECONCILE_INTERVAL = timedelta(days=1)
PARALLEL_CALLS = 20
NO_RESULT = "fieldwork ended without a result"


@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: str  # "full" or "quick"
    panels: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class PanelResult:
    panel_id: str
    fieldwork_number: str
    status: str  # "completed" (response_count) or "failed" (failure_reason)
    response_count: int = 0
    failure_reason: str = ""


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    ended: list[PanelResult] = field(default_factory=list)  # panels whose fieldwork ended
    stopped_fieldwork_numbers: list[str] = field(default_factory=list)  # quick studies only


@dataclass(frozen=True)
class StudyProgress:
    status: str  # fieldwork-running, stopping-fieldwork, closed, rejected
    total_panels: int = 0
    ended_panels: int = 0


@dataclass(frozen=True)
class FieldworkRecord:
    """One record per fieldwork number; the first recorded outcome wins."""

    panel_id: str
    status: str  # completed | failed | stopped
    response_count: int = 0
    failure_reason: str = ""


STUDY_PROGRESS = Attribute("study-progress", StudyProgress)
STUDY_REPORT = Attribute("study-report", StudyReport)
FIELDWORK_RECORDS = AttributeMap("fieldwork-records", FieldworkRecord)  # at most 500 small entries
FIELDWORK_REPORTS = Channel("fieldwork-reports", FieldworkOutcome)

StartFieldwork = Callable[[FieldworkRequest], Awaitable[None]]
Reconciler = Callable[[str], Awaitable["FieldworkRecord | None"]]
Stopper = Callable[[str, str], Awaitable["FieldworkRecord"]]


def fieldwork_number(study_number: str, index: int) -> str:
    return f"{study_number}-FW{index + 1:03d}"


def quorum(request: StudyRequest) -> int:
    """Ended fieldworks needed to close: all for a full study, half rounded up for a quick one."""
    n = len(request.panels)
    return n if request.kind == FULL else (n + 1) // 2


async def _bounded(items: list, work) -> list:
    gate = asyncio.Semaphore(PARALLEL_CALLS)

    async def one(item):
        async with gate:
            return await work(item)

    return list(await asyncio.gather(*(one(i) for i in items)))


# dex:group group-id:start group-label:"Start fieldwork"
# dex:explanation text:"Validate the study and start fieldwork on every panel."
class StartStudyFieldwork(Step[StudyRequest]):
    def __init__(self, start_fieldwork: StartFieldwork) -> None:
        self.start_fieldwork = start_fieldwork

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=1)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest
    ) -> StepDecision:
        problem = ""
        if input.kind not in (FULL, QUICK):
            problem = f"unknown study kind {input.kind!r}"
        elif not MIN_PANELS <= len(input.panels) <= MAX_PANELS:
            problem = f"a study needs {MIN_PANELS} to {MAX_PANELS} panels, got {len(input.panels)}"
        elif len(set(input.panels)) != len(input.panels):
            problem = "panels must be unique"
        if problem:
            STUDY_PROGRESS.set(context, StudyProgress("rejected"))
            return force_fail(problem)
        requests = [
            FieldworkRequest(
                fieldwork_number(input.study_number, i), panel, input.questionnaire, input.study_number
            )
            for i, panel in enumerate(input.panels)
        ]
        await _bounded(requests, self.start_fieldwork)  # stable IDs: a retry repeats the same starts
        STUDY_PROGRESS.set(context, StudyProgress("fieldwork-running", len(input.panels), 0))
        return go_to(AwaitFieldworkOutcomes, input)


# dex:group group-id:await group-label:"Await fieldwork"
# dex:explanation text:"Collect fieldwork reports, reconcile daily, and close or stop once the study kind allows."
class AwaitFieldworkOutcomes(Step[StudyRequest]):
    def __init__(self, reconcile: Reconciler) -> None:
        self.reconcile = reconcile

    def wait_for(self, context: Context, input: StudyRequest) -> Wait:
        return Wait.any_of(FIELDWORK_REPORTS.at_least(1), Timer.by_duration(RECONCILE_INTERVAL))

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            execute_load_attribute_maps=(FIELDWORK_RECORDS,),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest
    ) -> StepDecision:
        numbers = {fieldwork_number(input.study_number, i): p for i, p in enumerate(input.panels)}
        recorded = set(FIELDWORK_RECORDS.get_all_instance_keys(context))
        incoming: dict[str, FieldworkRecord] = {}
        for report in FIELDWORK_REPORTS.results(context):
            if report.fieldwork_number in numbers and report.fieldwork_number not in recorded:
                incoming.setdefault(
                    report.fieldwork_number,
                    FieldworkRecord(
                        numbers[report.fieldwork_number],
                        report.status,
                        report.response_count,
                        report.failure_reason,
                    ),
                )
        if context.has_timer_fired():
            open_numbers = [n for n in numbers if n not in recorded and n not in incoming]
            found = await _bounded(open_numbers, self.reconcile)
            for number, record in zip(open_numbers, found):
                if record is not None:
                    incoming[number] = FieldworkRecord(
                        numbers[number], record.status, record.response_count, record.failure_reason
                    )
        for number, record in incoming.items():
            FIELDWORK_RECORDS.set(context, number, record)
        ended = len(recorded) + len(incoming)
        total = len(numbers)
        if ended >= total:
            STUDY_PROGRESS.set(context, StudyProgress("fieldwork-running", total, ended))
            return go_to(CloseStudy, input)
        if ended >= quorum(input):
            STUDY_PROGRESS.set(context, StudyProgress("stopping-fieldwork", total, ended))
            return go_to(StopRemainingFieldwork, input)
        STUDY_PROGRESS.set(context, StudyProgress("fieldwork-running", total, ended))
        return go_to(AwaitFieldworkOutcomes, input)


# dex:group group-id:stop group-label:"Stop remaining fieldwork"
# dex:explanation text:"Quick study reached its quorum: stop every fieldwork still running so it stops paying respondents."
class StopRemainingFieldwork(Step[StudyRequest]):
    def __init__(self, stop: Stopper) -> None:
        self.stop = stop

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=1)),
            execute_load_attribute_maps=(FIELDWORK_RECORDS,),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest
    ) -> StepDecision:
        recorded = set(FIELDWORK_RECORDS.get_all_instance_keys(context))
        pending = [
            (fieldwork_number(input.study_number, i), panel)
            for i, panel in enumerate(input.panels)
            if fieldwork_number(input.study_number, i) not in recorded
        ]
        # Raises while a fieldwork is still closing, so Dex retries the Step and reads it again.
        results = await _bounded(pending, lambda item: self.stop(item[0], item[1]))
        for (number, _), record in zip(pending, results):
            FIELDWORK_RECORDS.set(context, number, record)
        return go_to(CloseStudy, input)


# dex:group group-id:close group-label:"Close study"
# dex:explanation text:"Build the report from the recorded fieldwork outcomes and close the study."
class CloseStudy(Step[StudyRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_maps=(FIELDWORK_RECORDS,))

    def execute(self, context: Context, input: StudyRequest) -> StepDecision:
        ended: list[PanelResult] = []
        stopped: list[str] = []
        for i, panel in enumerate(input.panels):
            number = fieldwork_number(input.study_number, i)
            record = FIELDWORK_RECORDS.get(context, number)
            if record is None:
                continue
            if record.status == STOPPED:
                stopped.append(number)
            else:
                ended.append(
                    PanelResult(panel, number, record.status, record.response_count, record.failure_reason)
                )
        report = StudyReport(input.study_number, input.kind, ended, stopped)
        STUDY_REPORT.set(context, report)
        STUDY_PROGRESS.set(context, StudyProgress("closed", len(input.panels), len(ended)))
        return force_complete(report)


class StudyFlow(Flow[StudyRequest]):
    def __init__(self, start_fieldwork: StartFieldwork, reconcile: Reconciler, stop: Stopper) -> None:
        self.start_study_fieldwork = StartStudyFieldwork(start_fieldwork)
        self.await_outcomes = AwaitFieldworkOutcomes(reconcile)
        self.stop_remaining = StopRemainingFieldwork(stop)
        self.close_study = CloseStudy()

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.start_study_fieldwork).other_steps(
            self.await_outcomes, self.stop_remaining, self.close_study
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY_PROGRESS, STUDY_REPORT, FIELDWORK_RECORDS, FIELDWORK_REPORTS)

    @rpc(timeout=timedelta(seconds=10))
    def record_fieldwork_outcome(self, context: Context, outcome: FieldworkOutcome) -> RPCResult[None]:
        FIELDWORK_REPORTS.publish(context, outcome)
        return RPCResult(None)


class ClientRef:
    """Late-bound Client: the Flows are built before the Client exists."""

    client: AsyncClient


class FieldworkGateway:
    """Reads and stops fieldwork through the Client; injected into the study Steps."""

    def __init__(self, ref: ClientRef) -> None:
        self.ref = ref

    async def reconcile(self, number: str) -> FieldworkRecord | None:
        """How the fieldwork ended, or None while it is still running."""
        client = self.ref.client
        try:
            info = await client.describe_flow(number)
            if info.status is FlowStatus.RUNNING:
                return None
            values = await client.get_attributes(number, FIELDWORK_OUTCOME)
        except FlowNotFoundError:
            return FieldworkRecord("", FAILED, 0, "fieldwork not found")
        outcome = values.get(FIELDWORK_OUTCOME)
        if outcome is not None:
            return FieldworkRecord(outcome.panel_id, outcome.status, outcome.response_count, outcome.failure_reason)
        return FieldworkRecord("", FAILED, 0, f"{NO_RESULT} ({info.status.value})")

    async def stop_for_quorum(self, number: str, panel_id: str) -> FieldworkRecord:
        client = self.ref.client
        try:
            await client.stop_flow(
                number, StopFlowOptions(type=StopType.CANCEL, reason="study reached its quorum")
            )
            stopped_now = True
        except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
            stopped_now = False
        record = await self.reconcile(number)
        if record is None:
            if stopped_now:
                return FieldworkRecord(panel_id, STOPPED)
            raise RuntimeError(f"fieldwork {number} is still closing")
        if record.failure_reason.startswith(NO_RESULT):
            return FieldworkRecord(panel_id, STOPPED)
        # It finished (or failed) just before or while being stopped: that outcome counts.
        return FieldworkRecord(panel_id, record.status, record.response_count, record.failure_reason)

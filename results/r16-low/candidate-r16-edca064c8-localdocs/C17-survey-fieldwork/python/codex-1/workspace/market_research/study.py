import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Literal
from urllib.parse import quote

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end,
    force_complete, go_to, go_to_many,
)

from .fieldwork import FieldworkInput, FieldworkOutcome, StopRequest
from .jobs import FieldworkJobs


@dataclass(frozen=True)
class Panel:
    panel_id: str
    fieldwork_number: str


@dataclass(frozen=True)
class StudyInput:
    study_number: str
    questionnaire: str
    kind: Literal["full", "quick"]
    panels: list[Panel]


@dataclass(frozen=True)
class AdmissionRequest:
    panel: Panel
    questionnaire: str


@dataclass(frozen=True)
class Admission:
    panel: Panel
    run_id: str | None


@dataclass(frozen=True)
class PanelResult:
    panel_id: str
    fieldwork_number: str
    status: str
    response_count: int | None
    reason: str | None


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    status: Literal["admitting", "running", "stopping", "closed"]
    ended: list[PanelResult]
    stopped_fieldwork_numbers: list[str]
    not_admitted: list[Panel]
    active: list[Panel]


@dataclass(frozen=True)
class StopResult:
    panel: Panel
    outcome: FieldworkOutcome


STUDY_REQUEST = Attribute("study-request", StudyInput)
REPORT = Attribute("study-report", StudyReport)
PENDING = Attribute("study-pending-fieldwork", list[Admission])
ADMISSIONS = Channel("study-admissions", Admission)
STOP_RESULTS = Channel("study-stop-results", StopResult)
DEX_CALL_OPTIONS = StepOptions(
    execute_method_timeout=timedelta(seconds=90),
    heartbeat_timeout=timedelta(seconds=90),
    execute_retry=RetryPolicy(
        initial_interval=timedelta(seconds=1),
        maximum_interval=timedelta(seconds=30),
        total_duration=timedelta(hours=2),
    ),
)


def study_id(number: str) -> str:
    return "study-" + quote(number, safe="")


def panel_result(panel: Panel, outcome: FieldworkOutcome, full: bool) -> PanelResult:
    if full and outcome.status == "stopped":
        outcome = replace(outcome, status="failed", reason=outcome.reason or "stopped")
    return PanelResult(
        panel.panel_id, panel.fieldwork_number, outcome.status,
        outcome.response_count, outcome.reason,
    )


def panel_order(panel: Panel | PanelResult) -> str:
    return panel.panel_id


# dex:group group-id:admission group-label:"Admit panels"
# dex:explanation text:"Dispatch one fieldwork admission per requested panel."
class DispatchAdmissions(Step[StudyInput]):
    def execute(self, context: Context, input: StudyInput) -> StepDecision:
        return go_to_many(
            StepMovement.of(CollectAdmissions, len(input.panels)),
            *(StepMovement.of(AdmitPanel, AdmissionRequest(panel, input.questionnaire))
              for panel in input.panels),
        )


# dex:group group-id:admission group-label:"Admit panels"
# dex:explanation text:"Claim a matching fieldwork run or record a conflicting request."
class AdmitPanel(Step[AdmissionRequest]):
    def __init__(self, jobs: FieldworkJobs) -> None:
        self.jobs = jobs

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_OPTIONS

    async def execute(self, context: AsyncContext, input: AdmissionRequest) -> StepDecision:
        request = FieldworkInput(
            input.panel.fieldwork_number, input.panel.panel_id, input.questionnaire
        )
        run_id = await self.jobs.admit(request, context.run_id)
        ADMISSIONS.publish(context, Admission(input.panel, run_id))
        return dead_end()


# dex:group group-id:admission group-label:"Admit panels"
# dex:explanation text:"Record the initial admission result for every panel."
class CollectAdmissions(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(ADMISSIONS.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        admissions = ADMISSIONS.results(context)
        admitted = [entry for entry in admissions if entry.run_id is not None]
        not_admitted = [entry.panel for entry in admissions if entry.run_id is None]
        report = REPORT.get(context)
        REPORT.set(context, replace(
            report, status="running", not_admitted=sorted(not_admitted, key=panel_order),
            active=sorted((entry.panel for entry in admitted), key=panel_order),
        ))
        PENDING.set(context, admitted)
        return go_to(ReconcileStudy, True)


# dex:group group-id:monitor group-label:"Monitor fieldwork"
# dex:explanation text:"Collect terminal fieldwork outcomes and evaluate the study's closing rule."
class ReconcileStudy(Step[bool]):
    def __init__(self, jobs: FieldworkJobs, poll: timedelta) -> None:
        self.jobs = jobs
        self.poll = poll

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_OPTIONS

    def wait_for(self, context: Context, input: bool) -> Wait:
        if input:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(self.poll))

    async def execute(self, context: AsyncContext, input: bool) -> StepDecision:
        request = STUDY_REQUEST.get(context)
        report = REPORT.get(context)
        pending = PENDING.get(context)
        limiter = asyncio.Semaphore(32)

        async def check(entry: Admission) -> FieldworkOutcome | None:
            async with limiter:
                return await self.jobs.terminal(entry.panel.fieldwork_number, entry.run_id)

        outcomes = await asyncio.gather(*(check(entry) for entry in pending))
        active = []
        ended = list(report.ended)
        for entry, outcome in zip(pending, outcomes, strict=True):
            if outcome is None:
                active.append(entry)
            else:
                ended.append(panel_result(entry.panel, outcome, request.kind == "full"))

        report = replace(
            report, ended=sorted(ended, key=panel_order),
            active=sorted((entry.panel for entry in active), key=panel_order),
        )

        if not active:
            report = replace(report, status="closed")
            REPORT.set(context, report)
            PENDING.set(context, [])
            return force_complete(report)

        if request.kind == "quick" and len(ended) >= (len(request.panels) + 1) // 2:
            REPORT.set(context, replace(report, status="stopping"))
            PENDING.set(context, active)
            return go_to_many(
                StepMovement.of(FinishQuickStudy, len(active)),
                *(StepMovement.of(StopOutstanding, entry) for entry in active),
            )

        if len(active) != len(pending):
            REPORT.set(context, report)
            PENDING.set(context, active)
        return go_to(ReconcileStudy, False)


# dex:group group-id:cleanup group-label:"Close quick study"
# dex:explanation text:"Request a payment stop on an exact admitted fieldwork run."
class StopOutstanding(Step[Admission]):
    def __init__(self, jobs: FieldworkJobs) -> None:
        self.jobs = jobs

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_OPTIONS

    async def execute(self, context: AsyncContext, input: Admission) -> StepDecision:
        await self.jobs.stop(
            input.panel.fieldwork_number, input.run_id,
            StopRequest("study_quorum", context.run_id), token=context.run_id,
        )
        return go_to(ConfirmStopped, input)


# dex:group group-id:cleanup group-label:"Close quick study"
# dex:explanation text:"Wait for the exact fieldwork run to confirm its terminal outcome."
class ConfirmStopped(Step[Admission]):
    def __init__(self, jobs: FieldworkJobs, poll: timedelta) -> None:
        self.jobs = jobs
        self.poll = poll

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_OPTIONS

    def wait_for(self, context: Context, input: Admission) -> Wait:
        return Wait.until(Timer.by_duration(self.poll))

    async def execute(self, context: AsyncContext, input: Admission) -> StepDecision:
        outcome = await self.jobs.terminal(input.panel.fieldwork_number, input.run_id)
        if outcome is None:
            return go_to(ConfirmStopped, input)
        STOP_RESULTS.publish(context, StopResult(input.panel, outcome))
        return dead_end()


# dex:group group-id:cleanup group-label:"Close quick study"
# dex:explanation text:"Publish the final report after every outstanding fieldwork result is known."
class FinishQuickStudy(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(STOP_RESULTS.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        report = REPORT.get(context)
        ended = list(report.ended)
        stopped = []
        for result in STOP_RESULTS.results(context):
            if result.outcome.status == "stopped" and result.outcome.stopped_by == context.run_id:
                stopped.append(result.panel.fieldwork_number)
            else:
                ended.append(panel_result(result.panel, result.outcome, full=False))
        report = replace(
            report, status="closed", ended=sorted(ended, key=panel_order),
            stopped_fieldwork_numbers=sorted(stopped), active=[],
        )
        REPORT.set(context, report)
        PENDING.set(context, [])
        return force_complete(report)


class Study(Flow[StudyInput]):
    def __init__(self, jobs: FieldworkJobs, poll: timedelta) -> None:
        self.dispatch = DispatchAdmissions()
        self.admit = AdmitPanel(jobs)
        self.collect = CollectAdmissions()
        self.reconcile = ReconcileStudy(jobs, poll)
        self.stop_outstanding = StopOutstanding(jobs)
        self.confirm_stopped = ConfirmStopped(jobs, poll)
        self.finish_quick = FinishQuickStudy()

    def get_steps(self) -> StepList[StudyInput]:
        return StepList.start_step(self.dispatch).other_steps(
            self.admit, self.collect, self.reconcile, self.stop_outstanding,
            self.confirm_stopped, self.finish_quick,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY_REQUEST, REPORT, PENDING, ADMISSIONS, STOP_RESULTS)

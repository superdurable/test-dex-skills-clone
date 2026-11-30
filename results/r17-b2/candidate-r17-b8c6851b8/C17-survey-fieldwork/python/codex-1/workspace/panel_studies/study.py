from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, Step, StepDecision,
    StepList, StepMovement, StepOptions, Timer, Wait, dead_end, force_complete, go_to, go_to_many,
)

from .jobs import FieldworkConflict, FieldworkJobs
from .models import (
    Admission, FieldworkRequest, Outcome, Panel, PanelResult, StudyProgress, StudyReport,
    StudyRequest, StudyUpdate,
)


STUDY_REQUEST = Attribute("study-request", StudyRequest)
STUDY_PROGRESS = Attribute("study-progress", StudyProgress)
STUDY_REPORT = Attribute("study-report", StudyReport)
UPDATES = Channel("panel-updates", StudyUpdate)
DEX_CALL_LIMITS = StepOptions(
    execute_method_timeout=timedelta(seconds=45),
    heartbeat_timeout=timedelta(seconds=45),
)


# dex:group group-id:admissions group-label:"Admit panels"
# dex:explanation text:"Start a durable admission branch for each requested panel."
class OpenStudy(Step[StudyRequest]):
    def execute(self, context: Context, input: StudyRequest) -> StepDecision:
        admissions = [
            StepMovement.of(AdmitPanel, p)
            for p in input.panels
        ]
        return go_to_many(*admissions, StepMovement.of(CollectPanelUpdates, None))


# dex:group group-id:admissions group-label:"Admit panels"
# dex:explanation text:"Start or claim the matching fieldwork run and record admission."
class AdmitPanel(Step[Panel]):
    def __init__(self, jobs: FieldworkJobs):
        self.jobs = jobs

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_LIMITS

    async def execute(self, context: AsyncContext, input: Panel) -> StepDecision:
        admission = context.get_last_heartbeat_value(Admission)
        if admission is None:
            try:
                request = STUDY_REQUEST.get(context)
                fieldwork = FieldworkRequest(input.fieldwork_number, input.panel_id, request.questionnaire)
                run_id = await self.jobs.start(fieldwork, f"study:{context.run_id}")
            except FieldworkConflict:
                run_id = None
            admission = Admission(input, run_id)
            await context.heartbeat(admission)

        UPDATES.publish(context, StudyUpdate(admission=admission))
        if admission.run_id is None:
            return dead_end()
        return go_to(ObserveFieldwork, admission)


# dex:group group-id:results group-label:"Collect results"
# dex:explanation text:"Reconcile the terminal outcome of the exact admitted fieldwork run."
class ObserveFieldwork(Step[Admission]):
    def __init__(self, jobs: FieldworkJobs, interval: timedelta):
        self.jobs = jobs
        self.interval = interval

    def wait_for(self, context: Context, input: Admission) -> Wait:
        return Wait.until(Timer.by_duration(self.interval))

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_LIMITS

    async def execute(self, context: AsyncContext, input: Admission) -> StepDecision:
        outcome = await self.jobs.outcome(input.panel.fieldwork_number, input.run_id)
        if outcome is None:
            return go_to(ObserveFieldwork, input)
        UPDATES.publish(context, StudyUpdate(result=PanelResult(input.panel, input.run_id, outcome)))
        return dead_end()


# dex:group group-id:results group-label:"Collect results"
# dex:explanation text:"Track admissions and outcomes, stop remaining quick-study work, and publish the report."
class CollectPanelUpdates(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(UPDATES.at_least(1))

    def execute(self, context: Context, input: None) -> StepDecision:
        request = STUDY_REQUEST.get(context)
        progress = STUDY_PROGRESS.get(context) or StudyProgress()
        admissions = dict(progress.admissions)
        ended = dict(progress.ended)
        for update in UPDATES.results(context):
            if update.admission is not None:
                admissions[update.admission.panel.panel_id] = update.admission
            if update.result is not None:
                ended[update.result.panel.panel_id] = update.result

        STUDY_PROGRESS.set(context, StudyProgress(admissions, ended, progress.settling))
        if len(admissions) < len(request.panels):
            return go_to(CollectPanelUpdates, None)

        pending = [
            a for a in admissions.values() if a.run_id is not None and a.panel.panel_id not in ended
        ]
        if not pending:
            report = make_report(request, admissions, ended, f"study:{context.run_id}")
            STUDY_REPORT.set(context, report)
            return force_complete(report)

        if request.kind == "quick" and not progress.settling and len(ended) >= (len(request.panels) + 1) // 2:
            STUDY_PROGRESS.set(context, StudyProgress(admissions, ended, True))
            stops = [StepMovement.of(StopAdmittedFieldwork, a) for a in pending]
            return go_to_many(
                *stops, StepMovement.of(CollectPanelUpdates, None),
            ).with_canceling_steps(ObserveFieldwork)

        return go_to(CollectPanelUpdates, None)


# dex:group group-id:close group-label:"Close quick study"
# dex:explanation text:"Request payment cessation on the remaining admitted run."
class StopAdmittedFieldwork(Step[Admission]):
    def __init__(self, jobs: FieldworkJobs):
        self.jobs = jobs

    def get_step_options(self) -> StepOptions:
        return DEX_CALL_LIMITS

    async def execute(self, context: AsyncContext, input: Admission) -> StepDecision:
        number = input.panel.fieldwork_number
        outcome = await self.jobs.outcome(number, input.run_id)
        if outcome is not None:
            UPDATES.publish(context, StudyUpdate(result=PanelResult(input.panel, input.run_id, outcome)))
            return dead_end()
        await self.jobs.stop(number, input.run_id, f"study:{context.run_id}")
        return go_to(ObserveFieldwork, input)


def make_report(
    request: StudyRequest, admissions: dict[str, Admission],
    ended: dict[str, PanelResult], stop_reason: str,
) -> StudyReport:
    results = []
    stopped = []
    rejected = []
    for panel in request.panels:
        if admissions[panel.panel_id].run_id is None:
            rejected.append(panel)
            continue
        result = ended[panel.panel_id]
        outcome = result.outcome
        if request.kind == "quick" and outcome.status == "stopped" and outcome.reason == stop_reason:
            stopped.append(panel.fieldwork_number)
            continue
        if request.kind == "full" and outcome.status == "stopped":
            outcome = Outcome("failed", reason=f"stopped:{outcome.reason}")
            result = PanelResult(panel, result.run_id, outcome)
        results.append(result)
    return StudyReport(request.study_number, request.kind, results, stopped, rejected)


class StudyFlow(Flow[StudyRequest]):
    def __init__(self, jobs: FieldworkJobs, interval: timedelta):
        self.open = OpenStudy()
        self.admit = AdmitPanel(jobs)
        self.observe = ObserveFieldwork(jobs, interval)
        self.collect = CollectPanelUpdates()
        self.stop = StopAdmittedFieldwork(jobs)

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.open).other_steps(
            self.admit, self.observe, self.collect, self.stop,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY_REQUEST, STUDY_PROGRESS, STUDY_REPORT, UPDATES)

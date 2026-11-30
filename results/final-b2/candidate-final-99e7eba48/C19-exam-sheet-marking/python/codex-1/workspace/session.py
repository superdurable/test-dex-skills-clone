from dataclasses import dataclass
from datetime import timedelta
from dex import (AsyncContext, Attribute, Channel, Context, Flow, IdReusePolicy,
                 PersistenceSchema, RPCResult, StartFlowOptions, Step, StepDecision,
                 StepList, StepMovement, StepOptions, Wait, force_complete_if_channels_empty,
                 go_to, rpc)
from grading import GradeRequest

@dataclass(frozen=True)
class SessionRequest:
    sheets: list[GradeRequest]

@dataclass(frozen=True)
class Counts:
    graded: int = 0
    grading: int = 0
    waiting: int = 0

COUNTS = Attribute('counts', Counts)
SHEETS = Channel('sheets', GradeRequest)
REPORTS = Channel('reports', str)

# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Accept the initial batch."
class AcceptBatch(Step[SessionRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(COUNTS.lock(),))

    def execute(self, context: Context, input: SessionRequest) -> StepDecision:
        for sheet in input.sheets:
            SHEETS.publish(context, sheet)
        return go_to(DispatchSheets, None)

# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Dispatch sheets and record completed grading jobs."
class DispatchSheets(Step[None]):
    def __init__(self, dependencies):
        self.dependencies = dependencies

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(COUNTS.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        counts = COUNTS.get(context) or Counts()
        if counts.grading == 0 and counts.waiting == 0:
            return Wait.skip_immediately()
        if counts.grading >= 10:
            return Wait.until(REPORTS.for_one())
        if counts.grading:
            return Wait.any_of(SHEETS.for_one(), REPORTS.for_one())
        return Wait.until(SHEETS.for_one())

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        counts = COUNTS.get(context) or Counts()
        reports = REPORTS.results(context)
        sheets = SHEETS.results(context)
        if reports:
            COUNTS.set(context, Counts(counts.graded + 1, counts.grading - 1, counts.waiting))
            return go_to(DispatchSheets, None)
        if sheets:
            sheet = sheets[0]
            await self.dependencies.client.start_flow(
                self.dependencies.grading, 'grade-' + sheet.grading_number, sheet,
                StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                                 request_id='grade-' + sheet.grading_number,
                                 ignore_already_started=True))
            COUNTS.set(context, Counts(counts.graded, counts.grading + 1, counts.waiting - 1))
            return go_to(DispatchSheets, None)
        return force_complete_if_channels_empty(counts, StepMovement.of(DispatchSheets, None), SHEETS, REPORTS)

class MarkingSession(Flow[SessionRequest]):
    def __init__(self, dependencies):
        self.accept = AcceptBatch()
        self.dispatch = DispatchSheets(dependencies)

    def get_steps(self) -> StepList[SessionRequest]:
        return StepList.start_step(self.accept).other_steps(self.dispatch)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(COUNTS, SHEETS, REPORTS)

    @rpc(lock_attributes=(COUNTS.lock(),))
    def submit_sheet(self, context: Context, input: GradeRequest) -> RPCResult[str]:
        counts = COUNTS.get(context) or Counts()
        if counts.waiting >= 2000:
            return RPCResult('full: retry later')
        SHEETS.publish(context, input)
        COUNTS.set(context, Counts(counts.graded, counts.grading, counts.waiting + 1))
        return RPCResult('accepted')

    @rpc()
    def record_grade(self, context: Context, input: str) -> RPCResult[str]:
        REPORTS.publish(context, input)
        return RPCResult('recorded')

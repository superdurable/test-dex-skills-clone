from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Context, Flow, PersistenceSchema, RPCInvokeOptions,
                 RPCResult, Step, StepDecision, StepList, StepOptions, go_to,
                 graceful_complete, rpc)

@dataclass(frozen=True)
class GradeRequest:
    session_id: str
    grading_number: str
    sheet: str

SCORE = Attribute('score', int)

# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Call the scoring service for the sheet."
class ScoreSheet(Step[GradeRequest]):
    def execute(self, context: Context, input: GradeRequest) -> StepDecision:
        SCORE.set(context, score_service(input.sheet, input.grading_number))
        return go_to(ReportGrade, input)

def score_service(sheet: str, idempotency_key: str) -> int:
    return 75

# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Report the completed grading job to its session."
class ReportGrade(Step[GradeRequest]):
    def __init__(self, dependencies):
        self.dependencies = dependencies

    async def execute(self, context: AsyncContext, input: GradeRequest) -> StepDecision:
        await self.dependencies.client.invoke_rpc(
            self.dependencies.session.record_grade, input.session_id, input.grading_number,
            options=RPCInvokeOptions(request_id='report-' + input.grading_number))
        return graceful_complete(input.grading_number)

class GradingFlow(Flow[GradeRequest]):
    def __init__(self, dependencies):
        self.score = ScoreSheet()
        self.report = ReportGrade(dependencies)

    def get_steps(self) -> StepList[GradeRequest]:
        return StepList.start_step(self.score).other_steps(self.report)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SCORE)

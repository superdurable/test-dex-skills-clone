from dataclasses import dataclass
from datetime import timedelta
from math import isfinite
from typing import TYPE_CHECKING

import httpx
from dex import (
    AsyncContext, Attribute, AttributeMap, Context, Flow,
    PersistenceSchema, RPCResult, RetryPolicy, Step,
    StepDecision, StepDurability, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, go_to, rpc,
)

from .models import Job, Outcome, Work

if TYPE_CHECKING:
    from .controller import Controller

# The provider guarantees a response within an hour. Allow transport overhead.
SCORE_WINDOW = timedelta(minutes=61)
DELIVERY_RETRY = RetryPolicy(total_duration=timedelta(days=14))


@dataclass(frozen=True)
class GradeRequest:
    dispatcher: str
    work: Work


@dataclass(frozen=True)
class GradeResult:
    status: str
    score: int | float | None = None
    error: str | None = None


JOB = Attribute("job", Job)
ACTIVE_OPERATION = Attribute("active-operation", str)
RESULT = Attribute("grade-result", GradeResult)
ATTEMPTS = AttributeMap("grading-attempts", GradeResult)
GRADE_LOCK = ACTIVE_OPERATION.lock()


def record_result(
    context: Context, request: GradeRequest, *, score: int | float | None = None,
    error: str | None = None,
) -> Outcome:
    previous = RESULT.get(context)
    succeeded = error is None
    newly_graded = succeeded and (previous is None or previous.score is None)
    result = GradeResult(
        "graded" if succeeded else "failed",
        score if succeeded or previous is None else previous.score,
        error,
    )
    work = request.work
    RESULT.set(context, result)
    ATTEMPTS.set(context, work.operation, GradeResult(result.status, score, error))
    return Outcome(work.operation, succeeded, newly_graded, work.regrade)


@dataclass(frozen=True)
class Report:
    dispatcher: str
    outcome: Outcome


# dex:group group-id:scoring group-label:"Scoring"
# dex:explanation text:"Send the scanned sheet to the scoring service and save the result."
class ScoreSheet(Step[GradeRequest]):
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=62),
            heartbeat_timeout=timedelta(minutes=62),
            execute_retry=RetryPolicy(maximum_attempts=1),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(ResolveInterruptedScore)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradeRequest,
    ) -> StepDecision:
        job = input.work.job
        response = await self.http.post("/scoring/scores", json={
            "grading_number": job.grading_number,
            "sheet_id": job.sheet.sheet_id,
            "candidate_number": job.sheet.candidate_number,
        })
        if response.status_code != 200:
            outcome = record_result(context, input, error=f"Scoring HTTP {response.status_code}")
        else:
            try:
                body = response.json()
            except ValueError:
                body = None
            score = body.get("score") if isinstance(body, dict) else None
            valid_score = type(score) is int or (type(score) is float and isfinite(score))
            if not valid_score or body.get("sheet_id") != job.sheet.sheet_id:
                outcome = record_result(context, input, error="Invalid scoring response")
            else:
                outcome = record_result(context, input, score=score)
        return go_to(ReportScore, Report(input.dispatcher, outcome))


# dex:group group-id:scoring group-label:"Scoring"
# dex:explanation text:"Keep the license slot reserved until an interrupted scoring call must have ended."
class ResolveInterruptedScore(Step[GradeRequest]):
    def wait_for(self, context: Context, input: GradeRequest) -> Wait:
        return Wait.until(Timer.by_duration(SCORE_WINDOW))

    def execute(self, context: Context, input: GradeRequest) -> StepDecision:
        outcome = record_result(context, input, error="Scoring call interrupted")
        return go_to(ReportScore, Report(input.dispatcher, outcome))


# dex:group group-id:reporting group-label:"Reporting"
# dex:explanation text:"Report the saved result to the dispatcher and make the job available for regrading."
class ReportScore(Step[Report]):
    def __init__(self, runtime: "Controller") -> None:
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=DELIVERY_RETRY)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Report,
    ) -> StepDecision:
        await self.runtime.report_grading(input.dispatcher, input.outcome)
        ACTIVE_OPERATION.delete(context)
        return dead_end()


class GradingJob(Flow[GradeRequest]):
    def __init__(self, runtime: "Controller", http: httpx.AsyncClient) -> None:
        self.score_sheet = ScoreSheet(http)
        self.interrupted_score = ResolveInterruptedScore()
        self.report_score = ReportScore(runtime)

    def get_steps(self) -> StepList[GradeRequest]:
        return StepList.start_step(self.score_sheet).other_steps(
            self.interrupted_score, self.report_score,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, ACTIVE_OPERATION, RESULT, ATTEMPTS)

    @rpc(lock_attributes=(GRADE_LOCK,))
    def begin_regrade(self, context: Context, request: GradeRequest) -> RPCResult[str]:
        work = request.work
        if ATTEMPTS.get(context, work.operation) is not None:
            return RPCResult("started")
        if ACTIVE_OPERATION.get(context) is not None:
            return RPCResult("busy")
        ACTIVE_OPERATION.set(context, work.operation)
        ATTEMPTS.set(context, work.operation, GradeResult("grading"))
        return RPCResult("started", next_steps=(StepMovement.of(ScoreSheet, request),))

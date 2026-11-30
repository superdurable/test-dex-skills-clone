import asyncio
from datetime import timedelta

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    graceful_complete,
)

from .models import GradingJob


JOB = Attribute("grading-job", GradingJob)
SCORE = Attribute("score", int)

# The provider can continue processing even if the client loses its connection.
# Leave room for the full provider duration before retrying an uncertain call.
RECOVERY_DELAY = timedelta(minutes=62)
ATTEMPT_TIMEOUT = timedelta(minutes=63)
HTTP_TIMEOUT_SECONDS = 61 * 60


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Send the scanned sheet to the scoring service and save its score."
class ScoreAnswerSheet(Step[GradingJob]):
    def __init__(self, scoring: httpx.AsyncClient | None) -> None:
        self.scoring = scoring

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=ATTEMPT_TIMEOUT,
            heartbeat_timeout=ATTEMPT_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=RECOVERY_DELAY,
                maximum_interval=RECOVERY_DELAY,
                maximum_attempts=3,
                total_duration=timedelta(hours=6),
            ),
        ).on_execute_failure_proceed_to(FailUnconfirmedScore)

    async def execute(
        self, context: AsyncContext, input: GradingJob
    ) -> StepDecision:
        assert self.scoring is not None
        async with asyncio.timeout(HTTP_TIMEOUT_SECONDS):
            response = await self.scoring.post(
                "scoring/scores",
                json={
                    "grading_number": input.grading_number,
                    "sheet_id": input.sheet.sheet_id,
                    "candidate_number": input.sheet.candidate_number,
                },
            )
        if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
            return force_fail(f"Scoring service rejected the sheet (HTTP {response.status_code})")
        response.raise_for_status()
        result = response.json()
        if result.get("sheet_id") != input.sheet.sheet_id or type(result.get("score")) is not int:
            raise ValueError("Scoring service returned an invalid score response")
        SCORE.set(context, result["score"])
        return graceful_complete(result["score"])


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Wait out a potentially outstanding scoring call before releasing the slot."
class FailUnconfirmedScore(Step[GradingJob]):
    def wait_for(self, context: Context, input: GradingJob) -> Wait:
        return Wait.until(Timer.by_duration(RECOVERY_DELAY))

    def execute(self, context: Context, input: GradingJob) -> StepDecision:
        error = context.recovery_error
        return force_fail(error.detail if error else "Scoring retries exhausted")


class SheetGradingFlow(Flow[GradingJob]):
    def __init__(self, scoring: httpx.AsyncClient | None = None) -> None:
        self.score = ScoreAnswerSheet(scoring)
        self.fail = FailUnconfirmedScore()

    def get_steps(self) -> StepList[GradingJob]:
        return StepList.start_step(self.score).other_steps(self.fail)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, SCORE)

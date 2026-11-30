from dataclasses import asdict, dataclass
from datetime import timedelta
from hashlib import sha256
import asyncio

import httpx
from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RetryPolicy,
    Step, StepDecision, StepDurability, StepList, StepOptions, Timer, Wait, force_complete,
)


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class GradeAttempt:
    grading_number: str
    revision: str
    sheet: Sheet
    previously_graded: bool = False

    @property
    def flow_id(self) -> str:
        key = sha256(self.grading_number.encode()).hexdigest()
        return f"grading-{key}-{self.revision}"


@dataclass(frozen=True)
class GradeResult:
    score: int | None = None
    error: str | None = None


RESULT = Attribute("grading-result", GradeResult)
CALL_TIMEOUT = timedelta(hours=1, seconds=10)
PROVIDER_DRAIN = timedelta(hours=1, seconds=10)
METHOD_TIMEOUT = timedelta(hours=1, minutes=2)


# dex:group group-id:score group-label:"Score sheet"
# dex:explanation text:"Wait for a scoring call with an uncertain outcome to finish before releasing its license slot."
class SettleUncertainScore(Step[GradeAttempt]):
    def wait_for(self, context: Context, input: GradeAttempt) -> Wait:
        return Wait.until(Timer.by_duration(PROVIDER_DRAIN))

    def execute(self, context: Context, input: GradeAttempt) -> StepDecision:
        result = GradeResult(error="Scoring outcome was uncertain. Regrade to try again.")
        RESULT.set(context, result)
        return force_complete(result)


# dex:group group-id:score group-label:"Score sheet"
# dex:explanation text:"Send the scanned sheet to the scoring service and store its score."
class ScoreSheet(Step[GradeAttempt]):
    def __init__(self, scoring: httpx.AsyncClient | None):
        self.scoring = scoring

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=METHOD_TIMEOUT,
            heartbeat_timeout=METHOD_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=1),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(SettleUncertainScore)

    async def execute(self, context: AsyncContext, input: GradeAttempt) -> StepDecision:
        if self.scoring is None:
            raise RuntimeError("Scoring client is required on the worker")

        if context.is_cancellation_requested():
            raise RuntimeError("Grading was canceled before scoring started")

        async with asyncio.timeout(CALL_TIMEOUT.total_seconds()):
            response = await self.scoring.post(
                "scoring/scores",
                json={**asdict(input.sheet), "grading_number": input.grading_number},
            )

        if response.is_success:
            try:
                body = response.json()
                score = body["score"]
                if body["sheet_id"] != input.sheet.sheet_id or type(score) is not int:
                    raise ValueError("Unexpected score response")
                result = GradeResult(score=score)
            except (ValueError, KeyError, TypeError):
                result = GradeResult(error="Scoring service returned an invalid result.")
        else:
            result = GradeResult(error=f"Scoring service returned HTTP {response.status_code}.")
        RESULT.set(context, result)
        return force_complete(result)


class SheetGrading(Flow[GradeAttempt]):
    def __init__(self, scoring: httpx.AsyncClient | None = None):
        self.score = ScoreSheet(scoring)
        self.settle = SettleUncertainScore()

    def get_steps(self) -> StepList[GradeAttempt]:
        return StepList.start_step(self.score).other_steps(self.settle)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RESULT)

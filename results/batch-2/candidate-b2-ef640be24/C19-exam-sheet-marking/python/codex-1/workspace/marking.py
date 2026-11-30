from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from dex import (AsyncClient, AsyncContext, Attribute, AttributeMap, Channel, Context, Flow,
    FlowStatus, IdReusePolicy, LongPollTimeoutError, PersistenceSchema,
    RPCResult, StartFlowOptions, Step, StepDecision, StepList, StepMovement,
    StepOptions, Wait, dead_end, force_complete_if_channels_empty, go_to,
    go_to_many, graceful_complete, rpc)

LIMIT = 2000
PARALLEL = 10

@dataclass(frozen=True)
class Sheet:
    grading_number: str
    session_number: str

@dataclass(frozen=True)
class Batch:
    sheets: list[Sheet]

WAITING = Attribute("waiting", int)
ACTIVE = Attribute("grading", int)
GRADED = Attribute("graded", int)
QUEUE = Channel("sheets", Sheet)
SCORE = Attribute("score", int)
JOB_SESSION = Attribute("session-number", str)
ADMITTED = AttributeMap("admitted", bool)


def score_sheet(grading_number: str) -> int:
    # Placeholder for an idempotent scoring service, keyed by grading_number.
    return 100

# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Score the sheet and record the result."
class ScoreSheet(Step[Sheet]):
    def execute(self, context: Context, input: Sheet) -> StepDecision:
        score = score_sheet(input.grading_number)
        SCORE.set(context, score)
        JOB_SESSION.set(context, input.session_number)
        return graceful_complete(score)

class GradingJob(Flow[Sheet]):
    def __init__(self) -> None:
        self.score = ScoreSheet()
    def get_steps(self) -> StepList[Sheet]:
        return StepList.start_step(self.score)
    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SCORE, JOB_SESSION)

# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Admit the initial batch and create ten grading lanes."
class StartSession(Step[Batch]):
    def execute(self, context: Context, input: Batch) -> StepDecision:
        if not input.sheets or len(input.sheets) > LIMIT:
            raise ValueError("initial batch must contain 1 to 2000 sheets")
        for sheet in input.sheets:
            QUEUE.publish(context, sheet)
        return go_to_many(*(StepMovement.of(TakeSheet, None) for _ in range(PARALLEL)))

# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Take one sheet into an available grading lane."
class TakeSheet(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(QUEUE.for_one())
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(WAITING.lock(), ACTIVE.lock()))
    def execute(self, context: Context, input: None) -> StepDecision:
        sheet = QUEUE.results(context)[0]
        WAITING.set(context, WAITING.get(context) - 1)
        ACTIVE.set(context, ACTIVE.get(context) + 1)
        return go_to(GradeSheet, sheet)

# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Start and await the independently tracked grading job."
class GradeSheet(Step[Sheet]):
    def __init__(self, job: GradingJob) -> None:
        self.job = job
        self.client: AsyncClient | None = None
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=3), heartbeat_timeout=timedelta(minutes=2))
    async def execute(self, context: AsyncContext, input: Sheet) -> StepDecision:  # type: ignore[override]
        assert self.client is not None
        flow_id = grading_id(input.grading_number)
        await self.client.start_flow(self.job, flow_id, input, StartFlowOptions(
            request_id="initial-" + input.grading_number, ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW))
        while True:
            try:
                result = await self.client.wait_for_flow(flow_id, timeout=timedelta(seconds=30))
                break
            except LongPollTimeoutError:
                await context.heartbeat(None)
        # A failed job must not be counted as graded.
        if result.status is not FlowStatus.COMPLETED:
            raise RuntimeError(f"grading job failed: {result.status} {result.error_message}")
        return go_to(FinishSheet, None)

# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Count a completed sheet and close only after the queue drains."
class FinishSheet(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(WAITING.lock(), ACTIVE.lock(), GRADED.lock()))
    def execute(self, context: Context, input: None) -> StepDecision:
        active = ACTIVE.get(context) - 1
        ACTIVE.set(context, active)
        GRADED.set(context, GRADED.get(context) + 1)
        if active == 0 and WAITING.get(context) == 0:
            return force_complete_if_channels_empty(None, StepMovement.of(TakeSheet, None), QUEUE)
        return go_to(TakeSheet, None)

class MarkingSession(Flow[Batch]):
    def __init__(self, job: GradingJob) -> None:
        self.start = StartSession()
        self.take = TakeSheet()
        self.grade = GradeSheet(job)
        self.finish = FinishSheet()
    def get_steps(self) -> StepList[Batch]:
        return StepList.start_step(self.start).other_steps(self.take, self.grade, self.finish)
    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(WAITING, ACTIVE, GRADED, QUEUE, ADMITTED)
    @rpc(lock_attributes=(WAITING.lock(),))
    def submit_sheet(self, context: Context, input: Sheet) -> RPCResult[str]:
        if not input.grading_number:
            return RPCResult("invalid")
        if ADMITTED.get(context, input.grading_number):
            return RPCResult("already_accepted")
        waiting = WAITING.get(context)
        if waiting >= LIMIT:
            return RPCResult("retry_later")
        ADMITTED.set(context, input.grading_number, True)
        WAITING.set(context, waiting + 1)
        QUEUE.publish(context, input)
        return RPCResult("accepted")

def session_id(number: str) -> str:
    return "session-" + number

def grading_id(number: str) -> str:
    return "grading-" + number

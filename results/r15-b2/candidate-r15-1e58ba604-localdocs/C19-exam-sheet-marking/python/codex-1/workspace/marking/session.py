from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import timedelta
from hashlib import sha256

from dex import (
    AsyncClient, AsyncContext, Attribute, AttributeMap, Context, Flow,
    FlowStatus, IdReusePolicy, LongPollTimeoutError, PersistenceSchema, RPCResult,
    StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, force_complete, go_to, go_to_many, rpc,
)

from .grading import (
    PROVIDER_DRAIN, RESULT, GradeAttempt, GradeResult, Sheet, SheetGrading,
)


MAX_WAITING = 2_000
MAX_GRADING = 10


def grading_number(session_number: str, sheet_id: str) -> str:
    return f"{session_number}/{sha256(sheet_id.encode()).hexdigest()}"


def job_key(number: str) -> str:
    return number.rsplit("/", 1)[-1]


@dataclass(frozen=True)
class SessionState:
    session_number: str
    regrades_only: bool = False
    closed: bool = False
    waiting: int = 0
    queue_head: int = 0
    being_graded: int = 0
    graded: int = 0
    failed: int = 0
    dispatch_pending: bool = False


@dataclass(frozen=True)
class JobRecord:
    attempt: GradeAttempt
    result: GradeResult | None = None


@dataclass(frozen=True)
class Admission:
    status: str
    grading_number: str | None = None
    revision: str | None = None


@dataclass(frozen=True)
class RegradeRequest:
    grading_number: str
    revision: str
    original: JobRecord | None = None


@dataclass(frozen=True)
class TrackedAttempt:
    attempt: GradeAttempt
    run_id: str


@dataclass(frozen=True)
class FinishedAttempt:
    attempt: GradeAttempt
    result: GradeResult


SESSION = Attribute("session", SessionState)
QUEUE = AttributeMap("waiting-sheets", GradeAttempt)
JOBS = AttributeMap("grading-jobs", JobRecord)
REGRADE_REQUESTS = AttributeMap("regrade-requests", bool)


def dispatch_options(state: SessionState) -> StepOptions:
    # The head advances only in Dispatch, so these keys stay valid while it queues.
    return StepOptions(
        execute_lock_attributes=(SESSION.lock(),),
        execute_load_attribute_map_instances=tuple(
            QUEUE.load(str(index))
            for index in range(state.queue_head, state.queue_head + MAX_GRADING)
        ),
    )


def enqueue(
    context: Context,
    state: SessionState,
    attempt: GradeAttempt,
    *,
    retrying_failure: bool = False,
) -> RPCResult[Admission]:
    needs_dispatch = not state.dispatch_pending and state.being_graded < MAX_GRADING
    SESSION.set(context, replace(
        state,
        waiting=state.waiting + 1,
        failed=state.failed - int(retrying_failure),
        dispatch_pending=state.dispatch_pending or needs_dispatch,
    ))
    QUEUE.set(context, str(state.queue_head + state.waiting), attempt)
    JOBS.set(context, job_key(attempt.grading_number), JobRecord(attempt))
    steps = ()
    if needs_dispatch:
        steps = (StepMovement.of(Dispatch, None, options=dispatch_options(state)),)
    return RPCResult(
        Admission("accepted", attempt.grading_number, attempt.revision),
        next_steps=steps,
    )


# dex:group group-id:dispatch group-label:"Dispatch sheets"
# dex:explanation text:"Schedule dispatch of the batch stored when the session starts."
class DispatchFirstBatch(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        state = SESSION.get(context)
        return go_to_many(StepMovement.of(Dispatch, None, options=dispatch_options(state)))


# dex:group group-id:dispatch group-label:"Dispatch sheets"
# dex:explanation text:"Reserve vacant grading slots for waiting sheets in arrival order."
class Dispatch(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SESSION.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = SESSION.get(context)
        batch_size = min(state.waiting, MAX_GRADING - state.being_graded)
        batch = []
        for index in range(state.queue_head, state.queue_head + batch_size):
            key = str(index)
            item = QUEUE.get(context, key)
            if item is None:
                raise RuntimeError(f"Missing waiting sheet at queue position {key}")
            batch.append(item)
            QUEUE.delete(context, key)
        SESSION.set(context, replace(
            state,
            waiting=state.waiting - batch_size,
            queue_head=state.queue_head + batch_size,
            being_graded=state.being_graded + batch_size,
            dispatch_pending=False,
        ))
        if not batch_size:
            return dead_end()
        return go_to_many(*(StepMovement.of(StartGrading, item) for item in batch))


# dex:group group-id:grading group-label:"Grade sheets"
# dex:explanation text:"Start the grading Flow for a reserved sheet using its immutable attempt identity."
class StartGrading(Step[GradeAttempt]):
    def __init__(self, grading: SheetGrading, get_client: Callable[[], AsyncClient]):
        self.grading = grading
        self.get_client = get_client

    async def execute(self, context: AsyncContext, input: GradeAttempt) -> StepDecision:
        run_id = await self.get_client().start_flow(
            self.grading,
            input.flow_id,
            input,
            StartFlowOptions(
                request_id="start-grading",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )
        return go_to(TrackGrading, TrackedAttempt(input, run_id))


# dex:group group-id:grading group-label:"Grade sheets"
# dex:explanation text:"Check the tracked grading run and collect its terminal score or failure."
class TrackGrading(Step[TrackedAttempt]):
    def __init__(self, get_client: Callable[[], AsyncClient]):
        self.get_client = get_client

    async def execute(self, context: AsyncContext, input: TrackedAttempt) -> StepDecision:
        client = self.get_client()
        try:
            terminal = await client.wait_for_flow(
                input.attempt.flow_id, timeout=timedelta(seconds=8),
            )
        except LongPollTimeoutError:
            return go_to(TrackGrading, input)

        info = await client.describe_flow(input.attempt.flow_id)
        if info.run_id != input.run_id:
            raise RuntimeError("The grading attempt run ID changed")
        if terminal.status is FlowStatus.COMPLETED:
            values = await client.get_attributes(input.attempt.flow_id, RESULT)
            result = values.get(RESULT)
            if result is not None:
                return go_to(FinishGrading, FinishedAttempt(input.attempt, result))
        return go_to(DrainAbnormalGrading, input)


# dex:group group-id:grading group-label:"Grade sheets"
# dex:explanation text:"Retain the slot after an abnormal grading exit that could leave a scoring call in flight."
class DrainAbnormalGrading(Step[TrackedAttempt]):
    def wait_for(self, context: Context, input: TrackedAttempt) -> Wait:
        return Wait.until(Timer.by_duration(PROVIDER_DRAIN))

    def execute(self, context: Context, input: TrackedAttempt) -> StepDecision:
        result = GradeResult(error="Grading ended without a result. Regrade to try again.")
        return go_to(FinishGrading, FinishedAttempt(input.attempt, result))


# dex:group group-id:dispatch group-label:"Dispatch sheets"
# dex:explanation text:"Record the grading outcome, release the slot, and close a drained marking session."
class FinishGrading(Step[FinishedAttempt]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SESSION.lock(),))

    def execute(self, context: Context, input: FinishedAttempt) -> StepDecision:
        state = SESSION.get(context)
        attempt = input.attempt
        scored = input.result.score is not None
        first_score = scored and not attempt.previously_graded
        no_score = not scored and not attempt.previously_graded
        JOBS.set(context, job_key(attempt.grading_number), JobRecord(attempt, input.result))
        updated = replace(
            state,
            being_graded=state.being_graded - 1,
            graded=state.graded + int(first_score),
            failed=state.failed + int(no_score),
        )
        if not updated.waiting and not updated.being_graded and not updated.regrades_only:
            closed = replace(updated, closed=True)
            SESSION.set(context, closed)
            return force_complete(closed)
        if updated.waiting and not updated.dispatch_pending:
            SESSION.set(context, replace(updated, dispatch_pending=True))
            return go_to_many(
                StepMovement.of(Dispatch, None, options=dispatch_options(updated))
            )
        SESSION.set(context, updated)
        return dead_end()


class MarkingSession(Flow[None]):
    def __init__(self, grading: SheetGrading, get_client: Callable[[], AsyncClient]):
        self.first_batch = DispatchFirstBatch()
        self.dispatch = Dispatch()
        self.start_grading = StartGrading(grading, get_client)
        self.track_grading = TrackGrading(get_client)
        self.drain = DrainAbnormalGrading()
        self.finish_grading = FinishGrading()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.first_batch).other_steps(
            self.dispatch, self.start_grading, self.track_grading, self.drain, self.finish_grading,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SESSION, QUEUE, JOBS, REGRADE_REQUESTS)

    @rpc(lock_attributes=(SESSION.lock(),))
    def submit_sheet(self, context: Context, sheet: Sheet) -> RPCResult[Admission]:
        state = SESSION.get(context)
        if state.closed or state.regrades_only:
            return RPCResult(Admission("closed"))
        number = grading_number(state.session_number, sheet.sheet_id)
        existing = JOBS.get(context, job_key(number))
        if existing is not None:
            if existing.attempt.sheet != sheet:
                return RPCResult(Admission("sheet_conflict", number))
            return RPCResult(Admission("accepted", number, "initial"))
        if state.waiting >= MAX_WAITING:
            return RPCResult(Admission("full"))
        return enqueue(context, state, GradeAttempt(number, "initial", sheet))

    @rpc(lock_attributes=(SESSION.lock(),))
    def regrade_sheet(self, context: Context, request: RegradeRequest) -> RPCResult[Admission]:
        state = SESSION.get(context)
        if state.closed:
            return RPCResult(Admission("closed"))
        number = request.grading_number
        if REGRADE_REQUESTS.get(context, request.revision):
            return RPCResult(Admission("accepted", number, request.revision))
        existing = JOBS.get(context, job_key(number))
        counted_here = existing is not None
        if existing is None and state.regrades_only:
            existing = request.original
        if existing is None or existing.attempt.grading_number != number:
            return RPCResult(Admission("not_found"))
        if existing.result is None:
            return RPCResult(Admission("grading_busy", number))
        if state.waiting >= MAX_WAITING:
            return RPCResult(Admission("full", number))

        previously_graded = (
            existing.attempt.previously_graded or existing.result.score is not None
        )
        attempt = GradeAttempt(number, request.revision, existing.attempt.sheet, previously_graded)
        REGRADE_REQUESTS.set(context, request.revision, True)
        return enqueue(
            context, state, attempt,
            retrying_failure=not previously_graded and counted_here,
        )

from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    AttributeMap,
    Context,
    Flow,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    PersistenceSchema,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    dead_end,
    force_complete,
    go_to,
    go_to_many,
    rpc,
)

from .grading import JOB, SheetGradingFlow
from .models import (
    GRADING_LIMIT,
    WAITING_LIMIT,
    Admission,
    GradingJob,
    SessionProgress,
    SessionState,
)


STATE = Attribute("session-state", SessionState, writes_require_lock=True)
PROGRESS = Attribute("session-progress", SessionProgress, writes_require_lock=STATE)
ADMITTED = AttributeMap("admitted-sheets", GradingJob, writes_require_lock=STATE)


@dataclass(frozen=True)
class StartedGrading:
    job: GradingJob
    run_id: str


@dataclass(frozen=True)
class FinishedGrading:
    job: GradingJob
    scored: bool


def save(context: Context, state: SessionState) -> None:
    STATE.set(context, state)
    PROGRESS.set(context, state.progress())


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Start the grading jobs reserved for the first batch."
class OpenSession(Step[list[GradingJob]]):
    def execute(self, context: Context, input: list[GradingJob]) -> StepDecision:
        return go_to_many(*(StepMovement.of(LaunchGrading, job) for job in input))


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Start or recover the independently tracked run for this grading slot."
class LaunchGrading(Step[GradingJob]):
    def __init__(self, grading: SheetGradingFlow) -> None:
        self.grading = grading
        self.client: AsyncClient | None = None

    def get_step_options(self) -> StepOptions:
        # Keep the slot and resume starts even after an extended Dex outage.
        return StepOptions().on_execute_failure_proceed_to(ResumeLaunch)

    async def execute(self, context: AsyncContext, input: GradingJob) -> StepDecision:
        assert self.client is not None
        number = input.grading_number
        reuse = IdReusePolicy.DISALLOW
        if input.previous_run_id:
            current = await self.client.describe_flow(number)
            values = await self.client.get_attributes(number, JOB, run_id=current.run_id)
            if values.get(JOB) == input:
                return go_to(AwaitGrading, StartedGrading(input, current.run_id))
            if current.run_id != input.previous_run_id or current.status == FlowStatus.RUNNING:
                return go_to(RecordGrading, FinishedGrading(input, False))
            reuse = IdReusePolicy.ALLOW_IF_NOT_RUNNING
        options = StartFlowOptions(
            request_id=input.operation_id,
            id_reuse_policy=reuse,
            ignore_already_started=True,
        ).with_attribute(JOB, input)
        try:
            run_id = await self.client.start_flow(self.grading, number, input, options)
        except FlowAlreadyStartedError:
            current = await self.client.describe_flow(number)
            values = await self.client.get_attributes(number, JOB, run_id=current.run_id)
            if values.get(JOB) != input:
                return go_to(RecordGrading, FinishedGrading(input, False))
            run_id = current.run_id
        return go_to(AwaitGrading, StartedGrading(input, run_id))


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Resume an unconfirmed downstream start using the same grading identity."
class ResumeLaunch(Step[GradingJob]):
    def execute(self, context: Context, input: GradingJob) -> StepDecision:
        return go_to(LaunchGrading, input)


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Reconcile the exact grading run before releasing its slot."
class AwaitGrading(Step[StartedGrading]):
    def __init__(self) -> None:
        self.client: AsyncClient | None = None

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(ResumeAwait)

    async def execute(self, context: AsyncContext, input: StartedGrading) -> StepDecision:
        assert self.client is not None
        try:
            result = await self.client.wait_for_flow(
                input.job.grading_number, timedelta(seconds=2), run_id=input.run_id
            )
        except LongPollTimeoutError:
            return go_to(AwaitGrading, input)
        except FlowNotFoundError:
            return go_to(RecordGrading, FinishedGrading(input.job, False))
        return go_to(
            RecordGrading, FinishedGrading(input.job, result.status == FlowStatus.COMPLETED)
        )


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Resume reconciliation after a prolonged Dex outage."
class ResumeAwait(Step[StartedGrading]):
    def execute(self, context: Context, input: StartedGrading) -> StepDecision:
        return go_to(AwaitGrading, input)


# dex:group group-id:session group-label:"Marking session"
# dex:explanation text:"Record the outcome, take the next waiting sheet, or close the drained session."
class RecordGrading(Step[FinishedGrading]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: FinishedGrading) -> StepDecision:
        state = STATE.get(context)
        assert state is not None and input.job in state.active
        remaining = [job for job in state.active if job != input.job]
        first_success = input.scored and (state.regrading or not input.job.previously_scored)
        state = replace(
            state,
            active=remaining,
            graded=state.graded + int(first_success),
            failed=state.failed + int(not input.scored),
        )
        if state.waiting:
            upcoming = state.waiting[0]
            save(context, replace(state, active=[*remaining, upcoming], waiting=state.waiting[1:]))
            return go_to(LaunchGrading, upcoming)
        if remaining:
            save(context, state)
            return dead_end()
        state = replace(state, closed=True)
        save(context, state)
        return force_complete(state.progress())


class MarkingSessionFlow(Flow[list[GradingJob]]):
    def __init__(self, grading: SheetGradingFlow) -> None:
        self.open = OpenSession()
        self.launch = LaunchGrading(grading)
        self.resume_launch = ResumeLaunch()
        self.await_grading = AwaitGrading()
        self.resume_await = ResumeAwait()
        self.record = RecordGrading()

    def get_steps(self) -> StepList[list[GradingJob]]:
        return StepList.start_step(self.open).other_steps(
            self.launch, self.resume_launch, self.await_grading, self.resume_await, self.record
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, PROGRESS, ADMITTED)

    @rpc(lock_attributes=(STATE.lock(),))
    def admit_sheet(self, context: Context, input: GradingJob) -> RPCResult[Admission]:
        state = STATE.get(context)
        assert state is not None
        number = input.grading_number
        if state.closed or (state.regrading and not input.previous_run_id):
            return RPCResult(Admission("closed", number))

        key = input.operation_id
        existing = ADMITTED.get(context, key)
        if existing is not None:
            status = "accepted" if existing == input else "conflict"
            return RPCResult(Admission(status, number))

        if input.previous_run_id and any(
            job.grading_number == number for job in (*state.active, *state.waiting)
        ):
            return RPCResult(Admission("grading_in_progress", number))

        if len(state.active) < GRADING_LIMIT:
            save(context, replace(state, active=[*state.active, input]))
            ADMITTED.set(context, key, input)
            return RPCResult(Admission("accepted", number), (StepMovement.of(LaunchGrading, input),))

        if len(state.waiting) >= WAITING_LIMIT:
            return RPCResult(Admission("retry_later", number))
        save(context, replace(state, waiting=[*state.waiting, input]))
        ADMITTED.set(context, key, input)
        return RPCResult(Admission("accepted", number))

from dataclasses import dataclass, replace
from datetime import timedelta
from typing import TYPE_CHECKING

from dex import (
    AsyncContext, Attribute, AttributeMap, Context, Flow, FlowAlreadyStartedError,
    IdReusePolicy, PersistenceSchema, RPCInvokeOptions, RPCResult,
    StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait, dead_end, force_complete, go_to, go_to_many, rpc,
)

from .grading import (
    ACTIVE_OPERATION, ATTEMPTS, DELIVERY_RETRY, JOB, RESULT, GradeRequest, GradeResult,
)
from .models import SLOTS, WAITING_LIMIT, Outcome, Work, grade_id

if TYPE_CHECKING:
    from .controller import Controller


@dataclass(frozen=True)
class SessionState:
    active: list[str]
    graded: int = 0
    failed: int = 0
    closed: bool = False
    regrades_only: bool = False


STATE = Attribute("session-state", SessionState)
WAITING = Attribute("waiting-sheets", list[Work])
ADMITTED = AttributeMap("admitted-work", Work)
SESSION_LOCK = STATE.lock()


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Start work in the slots reserved for the first batch."
class DispatchFirstBatch(Step[list[Work]]):
    def execute(self, context: Context, input: list[Work]) -> StepDecision:
        if not input:
            return dead_end()
        return go_to_many(*(StepMovement.of(RunGrading, work) for work in input))


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Start or regrade the independently tracked grading job."
class RunGrading(Step[Work]):
    def __init__(self, runtime: "Controller") -> None:
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=DELIVERY_RETRY)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        request = GradeRequest(context.flow_id, input)
        target = grade_id(input.job.grading_number)
        if input.regrade:
            reply = await self.runtime.call_locked(
                self.runtime.grading.begin_regrade, target, request,
                options=RPCInvokeOptions(load_attribute_map_instances=(ATTEMPTS.load(input.operation),)),
            )
            if reply == "busy":
                return go_to(WaitForGradingJob, input)
        else:
            options = (
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                    request_id=f"initial-{input.operation}",
                    ignore_already_started=True,
                )
                .with_attribute(JOB, input.job)
                .with_attribute(RESULT, GradeResult("grading"))
                .with_attribute(ACTIVE_OPERATION, input.operation)
                .with_attribute(ATTEMPTS, input.operation, GradeResult("grading"))
            )
            try:
                await self.runtime.client.start_flow(self.runtime.grading, target, request, options)
            except FlowAlreadyStartedError:
                values = await self.runtime.client.get_attributes(target, JOB)
                if values.get(JOB) != input.job:
                    raise
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Wait for the preceding attempt on this grading number to finish reporting."
class WaitForGradingJob(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=2)))

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(RunGrading, input)


# dex:group group-id:completion group-label:"Completion"
# dex:explanation text:"Release the slot, dispatch the oldest waiting work, or close the drained session."
class RecordGrading(Step[Outcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SESSION_LOCK,))

    def execute(self, context: Context, input: Outcome) -> StepDecision:
        state = STATE.get(context)
        if input.operation not in state.active:
            return dead_end()
        active = [operation for operation in state.active if operation != input.operation]
        waiting = WAITING.get(context) or []
        failed = state.failed
        if not input.regrade and not input.succeeded:
            failed += 1
        if input.regrade and input.newly_graded and not state.regrades_only:
            failed -= 1
        state = replace(state, active=active, graded=state.graded + int(input.newly_graded), failed=failed)
        if waiting:
            work = waiting[0]
            WAITING.set(context, waiting[1:])
            STATE.set(context, replace(state, active=[*active, work.operation]))
            return go_to(RunGrading, work)
        if not active and not state.regrades_only:
            STATE.set(context, replace(state, closed=True))
            return force_complete()
        STATE.set(context, state)
        return dead_end()


class MarkingSession(Flow[list[Work]]):
    def __init__(self, runtime: "Controller") -> None:
        self.first_batch = DispatchFirstBatch()
        self.run_grading = RunGrading(runtime)
        self.wait_for_grading = WaitForGradingJob()
        self.record_grading = RecordGrading()

    def get_steps(self) -> StepList[list[Work]]:
        return StepList.start_step(self.first_batch).other_steps(
            self.run_grading, self.wait_for_grading, self.record_grading,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, WAITING, ADMITTED)

    @rpc(lock_attributes=(SESSION_LOCK,))
    def admit_work(self, context: Context, work: Work) -> RPCResult[str]:
        receipt = ADMITTED.get(context, work.operation)
        if receipt is not None:
            return RPCResult("accepted" if receipt == work else "request_conflict")
        state = STATE.get(context)
        if state.closed or (state.regrades_only and not work.regrade):
            return RPCResult("closed")
        waiting = WAITING.get(context) or []
        if len(waiting) == WAITING_LIMIT:
            return RPCResult("retry_later")
        ADMITTED.set(context, work.operation, work)
        if len(state.active) < SLOTS:
            STATE.set(context, replace(state, active=[*state.active, work.operation]))
            return RPCResult("accepted", next_steps=(StepMovement.of(RunGrading, work),))
        WAITING.set(context, [*waiting, work])
        return RPCResult("accepted")

    @rpc(lock_attributes=(SESSION_LOCK,))
    def finish_grading(self, context: Context, outcome: Outcome) -> RPCResult[None]:
        # The transition, including the active-operation check, runs under the
        # same lock as admission. Request-ID deduplication bounds repeat reports.
        if outcome.operation not in STATE.get(context).active:
            return RPCResult(None)
        return RPCResult(None, next_steps=(StepMovement.of(RecordGrading, outcome),))

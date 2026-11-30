from dataclasses import asdict, dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowTimeoutPolicy, IdReusePolicy,
    PersistenceSchema, RPCResult, RetryPolicy, StartFlowOptions, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end,
    force_complete, go_to, rpc,
)

from .identity import flow_id_for
from .visit_service import VisitService


@dataclass(frozen=True)
class Visit:
    visit_number: str
    application_number: str | None = None
    applicant: str | None = None
    animal: str | None = None

    def booking(self, run_id: str) -> dict[str, str]:
        data = {key: value for key, value in asdict(self).items() if value is not None}
        return {**data, "reference": f"home-visit:{run_id}"}


VISIT = Attribute("visit", Visit)
VISIT_STATE = Attribute("visit_state", str, writes_require_lock=True)
VISIT_DEADLINE = timedelta(days=21)
BOOKED = Attribute("booked", bool)
SERVICE_TIMEOUT = timedelta(seconds=30)
SERVICE_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(minutes=1),
    total_duration=timedelta(hours=1),
)


def visit_id(visit_number: str) -> str:
    return flow_id_for("home-visit", visit_number)


def visit_options(
    visit: Visit, request_id: str, *, retry: bool = False
) -> StartFlowOptions:
    reuse = IdReusePolicy.ALLOW_IF_NOT_RUNNING if retry else IdReusePolicy.DISALLOW
    return StartFlowOptions(
        timeout=VISIT_DEADLINE,
        timeout_policy=FlowTimeoutPolicy.CANCEL,
        id_reuse_policy=reuse,
        request_id=request_id,
        ignore_already_started=retry,
    ).with_attribute(VISIT, visit).with_attribute(VISIT_STATE, "booking")


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Book the visit once per run, using the run's stable booking reference."
class BookVisit(Step[Visit]):
    def __init__(self, service: VisitService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SERVICE_TIMEOUT, execute_retry=SERVICE_RETRY,
        ).on_execute_failure_proceed_to(RecoverVisit)

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        await self.service.book(input.booking(context.run_id))
        BOOKED.set(context, True)
        return go_to(RecordVisit, "scheduled")


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Check the visit service after a durable polling interval."
class CheckVisit(Step[Visit]):
    def __init__(self, service: VisitService, poll_interval: timedelta) -> None:
        self.service = service
        self.poll_interval = poll_interval

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SERVICE_TIMEOUT, execute_retry=SERVICE_RETRY,
        ).on_execute_failure_proceed_to(RecoverVisit)

    def wait_for(self, context: Context, input: Visit) -> Wait:
        return Wait.until(Timer.by_duration(self.poll_interval))

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        status = await self.service.status(input.visit_number)
        if status == "scheduled":
            return go_to(CheckVisit, input)
        return go_to(RecordVisit, status)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Record a scheduled or finished visit if cancellation is not in progress."
class RecordVisit(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        if VISIT_STATE.get(context) == "stopping":
            return dead_end()
        VISIT_STATE.set(context, input)
        if input == "scheduled":
            return go_to(CheckVisit, VISIT.get(context))
        return force_complete(input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Recover an uncertain booking by entering visit cleanup."
class RecoverVisit(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: Visit) -> StepDecision:
        if VISIT_STATE.get(context) == "stopping":
            return dead_end()
        VISIT_STATE.set(context, "stopping")
        return go_to(CancelVisit, None)


# dex:group group-id:cancel group-label:"Cancel visit"
# dex:explanation text:"Cancel the visit and reconcile any booking that was in flight."
class CancelVisit(Step[None]):
    def __init__(self, service: VisitService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SERVICE_TIMEOUT, execute_retry=SERVICE_RETRY,
        ).on_execute_failure_proceed_to(RetryCancellation)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        visit = VISIT.get(context)
        status = await self.service.cancel(visit.visit_number)
        if BOOKED.get(context) and status != "scheduled":
            return go_to(FinishCancellation, status)
        # Resolve the original reference before a retry can open a new run.
        # The provider applies a pre-booking cancellation to this reference.
        await self.service.book(visit.booking(context.run_id))
        status = await self.service.status(visit.visit_number)
        if status == "scheduled":
            status = await self.service.cancel(visit.visit_number)
        if status == "scheduled":
            raise RuntimeError("Visit service has not confirmed cancellation")
        return go_to(FinishCancellation, status)


# dex:group group-id:cancel group-label:"Cancel visit"
# dex:explanation text:"Keep cancellation pending while the service is unavailable."
class RetryCancellation(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(CancelVisit, None)


# dex:group group-id:cancel group-label:"Cancel visit"
# dex:explanation text:"Close the visit with the service's confirmed status."
class FinishCancellation(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        VISIT_STATE.set(context, input)
        return force_complete(input)


class HomeVisit(Flow[Visit]):
    def __init__(self, service: VisitService, poll_interval: timedelta) -> None:
        self.book = BookVisit(service)
        self.check = CheckVisit(service, poll_interval)
        self.record = RecordVisit()
        self.recover_booking = RecoverVisit()
        self.cancel = CancelVisit(service)
        self.retry_cancellation = RetryCancellation()
        self.finish_cancellation = FinishCancellation()

    def get_steps(self) -> StepList[Visit]:
        return StepList.start_step(self.book).other_steps(
            self.check, self.record, self.recover_booking,
            self.cancel, self.retry_cancellation, self.finish_cancellation,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT, VISIT_STATE, BOOKED)

    @rpc(lock_attributes=(VISIT_STATE.lock(),))
    def stop_visit(self, context: Context) -> RPCResult[str]:
        state = VISIT_STATE.get(context)
        if state not in ("booking", "scheduled"):
            return RPCResult(state)
        VISIT_STATE.set(context, "stopping")
        return RPCResult(
            "stopping", next_steps=(StepMovement.of(CancelVisit, None),)
        ).with_canceling_steps(BookVisit, CheckVisit, RecordVisit, RecoverVisit)

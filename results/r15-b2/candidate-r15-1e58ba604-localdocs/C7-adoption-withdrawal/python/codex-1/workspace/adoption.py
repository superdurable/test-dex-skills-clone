import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta
from urllib.parse import quote
from uuid import uuid4

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, DexServiceError, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, PersistenceSchema, RPCInvokeOptions, RPCResult,
    RpcLockConflictError, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait, dead_end, force_complete, go_to, rpc,
)
from grpc import StatusCode

from home_visit import (
    HomeVisitFlow, LIVE_VISIT_STATES, QUICK_POLL_INTERVAL, Visit, VisitProgress,
    VisitSnapshot, visit_id, visit_options, visit_poll_interval,
)

ARBITRATION_WINDOW = timedelta(seconds=2)


@dataclass(frozen=True)
class Application:
    application_number: str
    applicant: str
    animal: str

    def home_visit(self) -> Visit:
        return Visit(f"adoption-{self.application_number}", self.application_number,
                     self.applicant, self.animal)


@dataclass(frozen=True)
class ApplicationState:
    application: Application
    visit_number: str
    status: str = "starting_visit"
    visit_run_id: str | None = None
    visit_status: str | None = None
    visit_stop_pending: bool = False
    stopped_visit_number: str | None = None


@dataclass(frozen=True)
class VisitClaim:
    visit_number: str
    run_id: str


@dataclass(frozen=True)
class StopConfirmation:
    claim: VisitClaim
    requested: bool


STATE = Attribute("application-state", ApplicationState)
DECISION = Channel("counselor-decision", str)
STATE_LOCK = (STATE.lock(),)
FINAL_STATES = {"approved", "declined", "withdrawn"}


def application_id(number: str) -> str:
    return "application-" + quote(number, safe="")


async def invoke_action(
    client: AsyncClient, method, flow_id: str, input=None, *, run_id: str = "",
    request_id: str | None = None,
):
    options = RPCInvokeOptions(request_id=request_id or str(uuid4()))
    for attempt in range(8):
        try:
            return await client.invoke_rpc(method, flow_id, input, run_id=run_id, options=options)
        except DexServiceError as error:
            retryable = isinstance(error, RpcLockConflictError) or error.code in (
                StatusCode.UNAVAILABLE, StatusCode.DEADLINE_EXCEEDED
            )
            if not retryable or attempt == 7:
                raise
            await asyncio.sleep(min(0.025 * 2 ** attempt, 0.5))


class VisitJobs:
    def __init__(self, flow: HomeVisitFlow):
        self.flow = flow
        self.client: AsyncClient

    async def read(self, number: str, run_id: str) -> VisitSnapshot:
        return await self.client.invoke_rpc(self.flow.read_visit, visit_id(number), run_id=run_id)

    async def start_for_application(self, visit: Visit, request_id: str) -> VisitClaim | None:
        flow_id = visit_id(visit.visit_number)
        try:
            run_id = await self.client.start_flow(
                self.flow, flow_id, visit, visit_options(visit, request_id, held=True)
            )
        except FlowAlreadyStartedError:
            return await self.claim_existing(visit)
        return VisitClaim(visit.visit_number, run_id)

    async def claim_existing(self, visit: Visit) -> VisitClaim | None:
        existing = await self.client.describe_flow(visit_id(visit.visit_number))
        if existing.flow_type != self.flow.get_flow_type():
            return None
        snapshot = await self.read(visit.visit_number, existing.run_id)
        if snapshot.visit != visit:
            return None
        return VisitClaim(visit.visit_number, existing.run_id)

    async def change(self, action, claim: VisitClaim, request_id: str) -> str | None:
        try:
            return await invoke_action(self.client, action, visit_id(claim.visit_number),
                                       run_id=claim.run_id, request_id=request_id)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            # The caller next reconciles this same run, including a terminal race.
            return

    async def outcome(self, claim: VisitClaim) -> VisitProgress | None:
        try:
            latest = await self.client.describe_flow(visit_id(claim.visit_number))
            if latest.run_id == claim.run_id and latest.status == FlowStatus.RUNNING:
                return None
            # The released SDK targets historical runs through RPC. If a newer
            # run exists, the reuse policy proves the claimed run already closed.
            snapshot = await self.read(claim.visit_number, claim.run_id)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return VisitProgress("unavailable")
        progress = snapshot.progress
        if progress.status in LIVE_VISIT_STATES:
            # For example, an operator used Dex StopFlow instead of the visit RPC.
            label = latest.status.value if latest.run_id == claim.run_id else "interrupted"
            return VisitProgress(label, progress.provider_status)
        return progress


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start or claim a separate home-visit run for this application."
class StartVisit(Step[Application]):
    def __init__(self, jobs: VisitJobs):
        self.jobs = jobs

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        visit = input.home_visit()
        claim = await self.jobs.start_for_application(visit, f"adoption:{context.run_id}")
        return go_to(RegisterVisit, claim)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Record the claimed run before authorizing booking or arranging its stop."
class RegisterVisit(Step[VisitClaim | None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCK)

    def execute(self, context: Context, input: VisitClaim | None) -> StepDecision:
        state = STATE.get(context)
        if input is None:
            STATE.set(context, replace(
                state, visit_status="identity_conflict", visit_stop_pending=False
            ))
            if state.status == "withdrawn":
                return force_complete("withdrawn")
            return go_to(ResolveApplication, "identity_conflict")
        state = replace(state, visit_run_id=input.run_id)
        if state.status == "withdrawn":
            STATE.set(context, replace(state, visit_stop_pending=True))
            return go_to(StopWithdrawnVisit, input)
        STATE.set(context, replace(state, status="waiting_for_visit"))
        return go_to(ReleaseVisit, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Release a newly claimed home visit so it can book with the provider."
class ReleaseVisit(Step[VisitClaim]):
    def __init__(self, jobs: VisitJobs):
        self.jobs = jobs

    async def execute(self, context: AsyncContext, input: VisitClaim) -> StepDecision:
        await self.jobs.change(self.jobs.flow.release_visit, input, f"release:{context.run_id}")
        return go_to(AwaitVisit, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Reconcile the terminal outcome of the exact visit run the application claimed."
class AwaitVisit(Step[VisitClaim]):
    def __init__(self, jobs: VisitJobs):
        self.jobs = jobs

    def wait_for(self, context: Context, input: VisitClaim) -> Wait:
        return Wait.until(Timer.by_duration(visit_poll_interval(context.flow_started_at)))

    async def execute(self, context: AsyncContext, input: VisitClaim) -> StepDecision:
        outcome = await self.jobs.outcome(input)
        if outcome is None:
            return go_to(AwaitVisit, input)
        return go_to(ResolveApplication, outcome.status)


# dex:group group-id:decision group-label:"Application decision"
# dex:explanation text:"Wait for the counselor to submit approval or decline."
class AwaitCounselor(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DECISION.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ResolveApplication, DECISION.results(context)[0])


# dex:group group-id:decision group-label:"Application decision"
# dex:explanation text:"Resolve a result or counselor decision after the withdrawal window."
class ResolveApplication(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCK)

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(ARBITRATION_WINDOW))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context)
        if state.status == "withdrawn" and state.visit_run_id is None:
            STATE.set(context, replace(state, visit_stop_pending=False))
            return force_complete("withdrawn")
        if state.status in FINAL_STATES:
            return dead_end()
        if input == "pass":
            STATE.set(context, replace(state, status="awaiting_counselor", visit_status=input))
            return go_to(AwaitCounselor, None)
        if state.status == "decision_pending":
            STATE.set(context, replace(state, status=input))
            return force_complete(input)
        STATE.set(context, replace(state, status="declined", visit_status=input))
        return force_complete("declined")


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Request a stop against the visit run claimed by this application."
class StopWithdrawnVisit(Step[VisitClaim]):
    def __init__(self, jobs: VisitJobs):
        self.jobs = jobs

    async def execute(self, context: AsyncContext, input: VisitClaim) -> StepDecision:
        status = await self.jobs.change(
            self.jobs.flow.stop_visit, input, f"withdraw:{context.run_id}"
        )
        return go_to(ConfirmVisitStopped, StopConfirmation(input, status == "stopping"))


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Confirm the visit outcome and record the visit number if it stopped."
class ConfirmVisitStopped(Step[StopConfirmation]):
    def __init__(self, jobs: VisitJobs):
        self.jobs = jobs

    def wait_for(self, context: Context, input: StopConfirmation) -> Wait:
        return Wait.until(Timer.by_duration(QUICK_POLL_INTERVAL))

    async def execute(self, context: AsyncContext, input: StopConfirmation) -> StepDecision:
        outcome = await self.jobs.outcome(input.claim)
        if outcome is None:
            return go_to(ConfirmVisitStopped, input)
        state = STATE.get(context)
        stopped = input.requested and outcome.status == "cancelled"
        STATE.set(context, replace(
            state,
            visit_status=outcome.status,
            visit_stop_pending=False,
            stopped_visit_number=input.claim.visit_number if stopped else None,
        ))
        return force_complete("withdrawn")


class AdoptionApplicationFlow(Flow[Application]):
    def __init__(self, jobs: VisitJobs):
        self.start = StartVisit(jobs)
        self.register = RegisterVisit()
        self.release = ReleaseVisit(jobs)
        self.await_visit = AwaitVisit(jobs)
        self.await_counselor = AwaitCounselor()
        self.resolve = ResolveApplication()
        self.stop_visit = StopWithdrawnVisit(jobs)
        self.confirm_stop = ConfirmVisitStopped(jobs)

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.start).other_steps(
            self.register, self.release, self.await_visit, self.await_counselor, self.resolve,
            self.stop_visit, self.confirm_stop
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, DECISION)

    @rpc(lock_attributes=STATE_LOCK)
    def decide(self, context: Context, input: bool) -> RPCResult[str]:
        state = STATE.get(context)
        if state.status != "awaiting_counselor":
            return RPCResult(state.status)
        STATE.set(context, replace(state, status="decision_pending"))
        DECISION.publish(context, "approved" if input else "declined")
        return RPCResult("decision_pending")

    @rpc(lock_attributes=STATE_LOCK)
    def withdraw(self, context: Context) -> RPCResult[str]:
        state = STATE.get(context)
        if state.status in FINAL_STATES:
            return RPCResult(state.status)
        claim = VisitClaim(state.visit_number, state.visit_run_id) if state.visit_run_id else None
        STATE.set(context, replace(state, status="withdrawn", visit_stop_pending=True))
        if claim is None:
            return RPCResult("withdrawn")
        return RPCResult(
            "withdrawn", next_steps=(StepMovement.of(StopWithdrawnVisit, claim),)
        ).with_canceling_steps(ReleaseVisit, AwaitVisit, AwaitCounselor, ResolveApplication)

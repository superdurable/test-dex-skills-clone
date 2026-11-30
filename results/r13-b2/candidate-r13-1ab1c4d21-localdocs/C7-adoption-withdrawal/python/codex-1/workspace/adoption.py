from dataclasses import dataclass, replace
from datetime import timedelta
from hashlib import sha256
from urllib.parse import quote

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, PersistenceSchema, RPCInvokeOptions,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from home_visit import (
    HomeVisitFlow, VISIT_DONE, Visit, VisitSnapshot, poll_delay, visit_flow_id, visit_options,
)

PRIORITY_WINDOW = timedelta(seconds=1)


@dataclass(frozen=True)
class Application:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class ApplicationState:
    application: Application
    visit_number: str
    status: str = "starting_visit"
    visit_run_id: str | None = None
    visit_status: str | None = None
    stopped_visit_number: str | None = None
    pending_decision: str | None = None


APP_STATE = Attribute("adoption-state", ApplicationState)
WITHDRAWALS = Channel("withdrawals", type(None))
COUNSELOR_DECISIONS = Channel("counselor-decisions", type(None))


def application_flow_id(number: str) -> str:
    return f"application-{quote(number, safe='')}"


def application_visit_number(number: str) -> str:
    return "adoption-" + sha256(number.encode()).hexdigest()[:32]


def finish_application(context: Context, state: ApplicationState, status: str) -> ApplicationState:
    final = replace(state, status=status, pending_decision=None)
    APP_STATE.set(context, final)
    return final


class VisitJobs:
    client: AsyncClient

    def __init__(self, flow: HomeVisitFlow):
        self.flow = flow

    async def read(self, number: str, run_id: str = "") -> VisitSnapshot:
        return await self.client.invoke_rpc(self.flow.read_visit, visit_flow_id(number), run_id=run_id)

    async def start(self, visit: Visit, request_id: str, *, retry: bool = False) -> str:
        return await self.client.start_flow(
            self.flow, visit_flow_id(visit.visit_number), visit,
            visit_options(visit, request_id, retry=retry),
        )

    async def stop(self, number: str, run_id: str, reason: str, request_id: str) -> None:
        try:
            await self.client.invoke_rpc(
                self.flow.stop_visit, visit_flow_id(number), reason, run_id=run_id,
                options=RPCInvokeOptions(request_id=request_id),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            # The caller reconciles the exact run before reporting a settled stop.
            pass


# dex:group group-id:home-visit group-label:"Home visit"
# dex:explanation text:"Start the independently tracked visit with a stable request identity."
class StartApplicationVisit(Step[Application]):
    def __init__(self, visits: VisitJobs):
        self.visits = visits

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        visit = Visit(
            application_visit_number(input.application_number), input.application_number,
            input.applicant, input.animal, context.run_id,
        )
        try:
            run_id = await self.visits.start(visit, f"application-visit:{context.run_id}")
        except FlowAlreadyStartedError:
            existing = await self.visits.read(visit.visit_number)
            if existing.state.visit != visit:
                return go_to(RecordVisitClaim, "")
            run_id = existing.run_id
        return go_to(RecordVisitClaim, run_id)


# dex:group group-id:home-visit group-label:"Home visit"
# dex:explanation text:"Record the specific visit run the application owns."
class RecordVisitClaim(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APP_STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = APP_STATE.get(context)
        if not input:
            if state.status == "withdrawing":
                return graceful_complete(finish_application(context, state, "withdrawn"))
            return graceful_complete(finish_application(context, state, "visit_conflict"))
        claimed = replace(state, visit_run_id=input)
        if state.status == "withdrawing":
            APP_STATE.set(context, claimed)
            return go_to(StopApplicationVisit, None)
        APP_STATE.set(context, replace(claimed, status="awaiting_visit"))
        return go_to(WatchVisit, None)


# dex:group group-id:home-visit group-label:"Home visit"
# dex:explanation text:"Check the claimed visit run or wake when the applicant withdraws."
class WatchVisit(Step[None]):
    def __init__(self, visits: VisitJobs):
        self.visits = visits

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(WITHDRAWALS.for_one(), Timer.by_duration(poll_delay(context)))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        state = APP_STATE.get(context)
        if state.status == "withdrawing":
            return go_to(ResolveVisit, None)
        snapshot = await self.visits.read(state.visit_number, state.visit_run_id)
        return go_to(ResolveVisit, snapshot.state.status)


# dex:group group-id:home-visit group-label:"Home visit"
# dex:explanation text:"Give withdrawal priority before committing the home visit result."
class ResolveVisit(Step[str | None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APP_STATE.lock(),))

    def wait_for(self, context: Context, input: str | None) -> Wait:
        if input in VISIT_DONE:
            return Wait.until(Timer.by_duration(PRIORITY_WINDOW))
        return Wait.skip_immediately()

    def execute(self, context: Context, input: str | None) -> StepDecision:
        prior = APP_STATE.get(context)
        state = prior if input is None else replace(prior, visit_status=input)
        if state.status == "withdrawing":
            if input in VISIT_DONE:
                return graceful_complete(finish_application(context, state, "withdrawn"))
            return go_to(StopApplicationVisit, None)
        if input == "pass":
            APP_STATE.set(context, replace(state, status="awaiting_counselor"))
            return go_to(WaitForCounselor, None)
        if input in VISIT_DONE:
            return graceful_complete(finish_application(context, state, "declined"))
        if state != prior:
            APP_STATE.set(context, state)
        return go_to(WatchVisit, None)


# dex:group group-id:counselor group-label:"Counselor decision"
# dex:explanation text:"Wait for a counselor decision or withdrawal."
class WaitForCounselor(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(WITHDRAWALS.for_one(), COUNSELOR_DECISIONS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ResolveCounselor, None)


# dex:group group-id:counselor group-label:"Counselor decision"
# dex:explanation text:"Close the decision window, checking withdrawal before the counselor decision."
class ResolveCounselor(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APP_STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        if APP_STATE.get(context).status == "withdrawing":
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(PRIORITY_WINDOW))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = APP_STATE.get(context)
        if state.status == "withdrawing":
            return graceful_complete(finish_application(context, state, "withdrawn"))
        if state.pending_decision is None:
            raise RuntimeError("Counselor arbitration ran without a pending decision")
        return graceful_complete(finish_application(context, state, state.pending_decision))


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Request a stop on the claimed visit run so the provider can cancel it."
class StopApplicationVisit(Step[None]):
    def __init__(self, visits: VisitJobs):
        self.visits = visits

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        state = APP_STATE.get(context)
        await self.visits.stop(
            state.visit_number, state.visit_run_id, "withdrawal", f"withdrawal:{context.run_id}",
        )
        return go_to(ConfirmVisitStopped, None)


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Wait for the visit to settle and record its number if withdrawal stopped it."
class ConfirmVisitStopped(Step[None]):
    def __init__(self, visits: VisitJobs):
        self.visits = visits

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=2)))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        state = APP_STATE.get(context)
        snapshot = await self.visits.read(state.visit_number, state.visit_run_id)
        visit = snapshot.state
        if visit.status not in VISIT_DONE:
            return go_to(ConfirmVisitStopped, None)
        stopped_number = state.visit_number if (
            visit.status == "cancelled" and visit.stop_reason == "withdrawal"
        ) else None
        state = replace(state, visit_status=visit.status, stopped_visit_number=stopped_number)
        return graceful_complete(finish_application(context, state, "withdrawn"))


class AdoptionApplicationFlow(Flow[Application]):
    def __init__(self, visits: VisitJobs):
        self.start_visit = StartApplicationVisit(visits)
        self.record_visit_claim = RecordVisitClaim()
        self.watch_visit = WatchVisit(visits)
        self.resolve_visit = ResolveVisit()
        self.wait_for_counselor = WaitForCounselor()
        self.resolve_counselor = ResolveCounselor()
        self.stop_visit = StopApplicationVisit(visits)
        self.confirm_visit_stopped = ConfirmVisitStopped(visits)

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.start_visit).other_steps(
            self.record_visit_claim, self.watch_visit, self.resolve_visit,
            self.wait_for_counselor, self.resolve_counselor, self.stop_visit,
            self.confirm_visit_stopped,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APP_STATE, WITHDRAWALS, COUNSELOR_DECISIONS)

    @rpc(lock_attributes=(APP_STATE.lock(),))
    def withdraw(self, context: Context) -> RPCResult[str]:
        state = APP_STATE.get(context)
        if state.status in {"starting_visit", "awaiting_visit", "awaiting_counselor"}:
            APP_STATE.set(context, replace(state, status="withdrawing"))
            WITHDRAWALS.publish(context, None)
            return RPCResult("accepted")
        return RPCResult(state.status)

    @rpc(lock_attributes=(APP_STATE.lock(),))
    def decide(self, context: Context, decision: str) -> RPCResult[str]:
        if decision not in {"approved", "declined"}:
            raise ValueError("Invalid counselor decision")
        state = APP_STATE.get(context)
        if state.status != "awaiting_counselor":
            return RPCResult(state.status)
        if state.pending_decision is not None:
            return RPCResult("decision_pending")
        APP_STATE.set(context, replace(state, pending_decision=decision))
        COUNSELOR_DECISIONS.publish(context, None)
        return RPCResult("accepted")

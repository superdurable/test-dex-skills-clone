import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, PersistenceSchema,
    RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    force_complete, go_to, rpc,
)

from .dex_calls import invoke_action
from .home_visit import HomeVisit, VISIT, VISIT_STATE, Visit, visit_id, visit_options
from .identity import flow_id_for


@dataclass(frozen=True)
class Application:
    application_number: str
    applicant: str
    animal: str

    def visit(self) -> Visit:
        return Visit(
            f"adoption-{self.application_number}", self.application_number,
            self.applicant, self.animal,
        )


@dataclass(frozen=True)
class ApplicationState:
    status: str = "awaiting_visit"
    counselor_proposal: str | None = None
    visit_outcome: str | None = None
    stopped_visit_number: str | None = None


@dataclass(frozen=True)
class VisitRun:
    visit_number: str
    run_id: str


APPLICATION = Attribute("application", Application)
APPLICATION_STATE = Attribute("application_state", ApplicationState, writes_require_lock=True)
CLAIMED_VISIT = Attribute("claimed_visit", VisitRun, writes_require_lock=APPLICATION_STATE)
WAKE = Channel("application_wake", bool)
DECISION_WINDOW = timedelta(seconds=2)
ACTIVE_APPLICATION_STATES = ("awaiting_visit", "awaiting_counselor")


def application_id(application_number: str) -> str:
    return flow_id_for("adoption", application_number)


class VisitJobs:
    def __init__(self, flow: HomeVisit) -> None:
        self.flow = flow
        self.client: AsyncClient

    async def start_for_application(self, visit: Visit, request_id: str) -> str | None:
        flow_id = visit_id(visit.visit_number)
        async with asyncio.timeout(12):
            try:
                return await self.client.start_flow(
                    self.flow, flow_id, visit, visit_options(visit, request_id)
                )
            except FlowAlreadyStartedError:
                return await self.find_matching(visit)

    async def find_matching(self, visit: Visit) -> str | None:
        flow_id = visit_id(visit.visit_number)
        async with asyncio.timeout(12):
            try:
                info = await self.client.describe_flow(flow_id)
                attrs = await self.client.get_attributes(flow_id, VISIT, run_id=info.run_id)
            except FlowNotFoundError:
                return None
            return info.run_id if attrs.get(VISIT) == visit else None

    async def outcome(self, claimed: VisitRun) -> str | None:
        flow_id = visit_id(claimed.visit_number)
        async with asyncio.timeout(12):
            try:
                info = await self.client.describe_flow(flow_id, run_id=claimed.run_id)
                if info.status == FlowStatus.RUNNING:
                    return None
                attrs = await self.client.get_attributes(
                    flow_id, VISIT_STATE, run_id=claimed.run_id
                )
            except FlowNotFoundError:
                return "unavailable"
            status = attrs.get(VISIT_STATE)
            if status in ("pass", "fail", "cancelled"):
                return status
            return "unavailable"

    async def stop(self, claimed: VisitRun, request_id: str) -> None:
        async with asyncio.timeout(12):
            try:
                await invoke_action(
                    self.client, self.flow.stop_visit, visit_id(claimed.visit_number),
                    run_id=claimed.run_id, request_id=request_id,
                )
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                # The next Step reads this exact run to confirm how it ended.
                pass


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start or claim the independently tracked home visit."
class StartApplicationVisit(Step[Application]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        visit = input.visit()
        if APPLICATION_STATE.get(context).status == "withdrawing":
            run_id = await self.visits.find_matching(visit)
        else:
            run_id = await self.visits.start_for_application(
                visit, f"adoption:{context.run_id}:visit"
            )
        claimed = VisitRun(visit.visit_number, run_id) if run_id else None
        return go_to(LinkVisit, claimed)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Record the exact visit run and hand off any withdrawal received during its start."
class LinkVisit(Step[VisitRun | None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATE.lock(),))

    def execute(self, context: Context, input: VisitRun | None) -> StepDecision:
        withdrawing = APPLICATION_STATE.get(context).status == "withdrawing"
        if input is None:
            if withdrawing:
                return go_to(RecordWithdrawal, None)
            return go_to(ResolveVisit, "identity_conflict")
        CLAIMED_VISIT.set(context, input)
        if withdrawing:
            return go_to(StopApplicationVisit, None)
        return go_to(AwaitVisit, None)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Reconcile the claimed visit run or wake when the applicant withdraws."
class AwaitVisit(Step[None]):
    def __init__(self, visits: VisitJobs, poll_interval: timedelta) -> None:
        self.visits = visits
        self.poll_interval = poll_interval

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(WAKE.for_one(), Timer.by_duration(self.poll_interval))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        outcome = await self.visits.outcome(CLAIMED_VISIT.get(context))
        if outcome is None:
            return go_to(AwaitVisit, None)
        return go_to(ResolveVisit, outcome)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Give an admitted withdrawal priority before applying the visit result."
class ResolveVisit(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.any_of(WAKE.for_one(), Timer.by_duration(DECISION_WINDOW))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = APPLICATION_STATE.get(context)
        if state.status == "withdrawing":
            return go_to(StopApplicationVisit, None)
        if input == "pass":
            APPLICATION_STATE.set(
                context, replace(state, status="awaiting_counselor", visit_outcome=input)
            )
            return go_to(AwaitCounselor, None)
        status = "declined" if input == "fail" else "visit_incomplete"
        final = replace(state, status=status, visit_outcome=input)
        APPLICATION_STATE.set(context, final)
        return force_complete(final)


# dex:group group-id:counselor group-label:"Counselor decision"
# dex:explanation text:"Wait for a counselor proposal or a withdrawal."
class AwaitCounselor(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(WAKE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        if APPLICATION_STATE.get(context).status == "withdrawing":
            return go_to(RecordWithdrawal, None)
        return go_to(ResolveCounselor, None)


# dex:group group-id:counselor group-label:"Counselor decision"
# dex:explanation text:"Commit the counselor decision unless a withdrawal was admitted."
class ResolveCounselor(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(WAKE.for_one(), Timer.by_duration(DECISION_WINDOW))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = APPLICATION_STATE.get(context)
        if state.status == "withdrawing":
            return go_to(RecordWithdrawal, None)
        assert state.counselor_proposal is not None
        final = replace(state, status=state.counselor_proposal, counselor_proposal=None)
        APPLICATION_STATE.set(context, final)
        return force_complete(final)


# dex:group group-id:withdraw group-label:"Withdrawal"
# dex:explanation text:"Ask the claimed visit run to cancel its booking."
class StopApplicationVisit(Step[None]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        claimed = CLAIMED_VISIT.get(context)
        if claimed is None:
            return go_to(RecordWithdrawal, None)
        await self.visits.stop(claimed, f"adoption:{context.run_id}:withdraw")
        return go_to(ConfirmVisitStopped, None)


# dex:group group-id:withdraw group-label:"Withdrawal"
# dex:explanation text:"Wait for the claimed visit run to finish cancellation or confirm it already ended."
class ConfirmVisitStopped(Step[None]):
    def __init__(self, visits: VisitJobs, poll_interval: timedelta) -> None:
        self.visits = visits
        self.poll_interval = poll_interval

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(self.poll_interval))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        claimed = CLAIMED_VISIT.get(context)
        outcome = await self.visits.outcome(claimed)
        if outcome is None:
            return go_to(ConfirmVisitStopped, None)
        return go_to(RecordWithdrawal, outcome)


# dex:group group-id:withdraw group-label:"Withdrawal"
# dex:explanation text:"Close the application and record the visit number if cancellation was confirmed."
class RecordWithdrawal(Step[str | None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATE.lock(),))

    def execute(self, context: Context, input: str | None) -> StepDecision:
        state = APPLICATION_STATE.get(context)
        claimed = CLAIMED_VISIT.get(context)
        stopped = claimed.visit_number if claimed and input == "cancelled" else None
        final = ApplicationState(
            status="withdrawn", visit_outcome=input or state.visit_outcome,
            stopped_visit_number=stopped,
        )
        APPLICATION_STATE.set(context, final)
        return force_complete(final)


class AdoptionApplication(Flow[Application]):
    def __init__(self, visits: VisitJobs, poll_interval: timedelta) -> None:
        self.start_visit = StartApplicationVisit(visits)
        self.link_visit = LinkVisit()
        self.await_visit = AwaitVisit(visits, poll_interval)
        self.resolve_visit = ResolveVisit()
        self.await_counselor = AwaitCounselor()
        self.resolve_counselor = ResolveCounselor()
        self.stop_visit = StopApplicationVisit(visits)
        self.confirm_stop = ConfirmVisitStopped(visits, min(poll_interval, timedelta(seconds=5)))
        self.record_withdrawal = RecordWithdrawal()

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.start_visit).other_steps(
            self.link_visit, self.await_visit, self.resolve_visit, self.await_counselor,
            self.resolve_counselor, self.stop_visit, self.confirm_stop, self.record_withdrawal,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APPLICATION, APPLICATION_STATE, CLAIMED_VISIT, WAKE)

    @rpc(lock_attributes=(APPLICATION_STATE.lock(),))
    def withdraw(self, context: Context) -> RPCResult[ApplicationState]:
        state = APPLICATION_STATE.get(context)
        if state.status not in ACTIVE_APPLICATION_STATES:
            return RPCResult(state)
        withdrawing = replace(state, status="withdrawing", counselor_proposal=None)
        APPLICATION_STATE.set(context, withdrawing)
        if state.status == "awaiting_counselor":
            return RPCResult(
                withdrawing, next_steps=(StepMovement.of(RecordWithdrawal, None),)
            ).with_canceling_steps(AwaitCounselor, ResolveCounselor)
        if CLAIMED_VISIT.get(context) is not None:
            return RPCResult(
                withdrawing, next_steps=(StepMovement.of(StopApplicationVisit, None),)
            ).with_canceling_steps(AwaitVisit, ResolveVisit)
        WAKE.publish(context, True)
        return RPCResult(withdrawing)

    @rpc(lock_attributes=(APPLICATION_STATE.lock(),))
    def submit_decision(self, context: Context, decision: str) -> RPCResult[ApplicationState]:
        if decision not in ("approved", "declined"):
            raise ValueError("Counselor decision must be approved or declined")
        state = APPLICATION_STATE.get(context)
        if state.status == "awaiting_counselor" and state.counselor_proposal is None:
            state = replace(state, counselor_proposal=decision)
            APPLICATION_STATE.set(context, state)
            WAKE.publish(context, True)
        return RPCResult(state)

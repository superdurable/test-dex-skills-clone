"""Dex adoption application and independently managed home visit flows."""
import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (AsyncClient, AsyncContext, Attribute, Channel, Context, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, FlowTimeoutPolicy, IdReusePolicy,
    LongPollTimeoutError, PersistenceSchema, RPCResult, StartFlowOptions, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end,
    force_complete_if_channels_empty, go_to, go_to_many, graceful_complete, rpc)


@dataclass(frozen=True)
class Application:
    application_number: str
    applicant: str
    animal: str
    visit_number: str
    # Stub service result: pass, fail, or pending.
    visit_result: str = "pending"


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    applicant: str
    animal: str
    visit_number: str
    status: str = "starting_visit"
    stopped_visit_number: str = ""


@dataclass(frozen=True)
class Visit:
    visit_number: str
    fixed_result: str = "pending"


STATE = Attribute("application-state", ApplicationState)
WITHDRAW = Channel("withdraw", bool)
DECISION = Channel("counselor-decision", bool)
VISIT_DONE = Channel("visit-result", str)
VISIT_STATE = Attribute("visit-state", str)


def visit_service_result(visit: Visit) -> str:
    """Replace with a bounded, cancellation-aware service call in production."""
    return visit.fixed_result


def visit_options(visit: Visit) -> StartFlowOptions:
    return StartFlowOptions(timeout=timedelta(days=21),
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=f"visit:{visit.visit_number}", ignore_already_started=True)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Ask the visit service for its result."
class CheckVisit(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=22),
                           heartbeat_timeout=timedelta(minutes=1))

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        while True:
            result = visit_service_result(input)
            if result in ("pass", "fail"):
                VISIT_STATE.set(context, result)
                return graceful_complete(result)
            await context.heartbeat("pending")
            await asyncio.sleep(20)


class HomeVisit(Flow[Visit]):
    def __init__(self) -> None:
        self.check = CheckVisit()

    def get_steps(self) -> StepList[Visit]:
        return StepList.start_step(self.check)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_STATE)

    def handle_timeout(self, context: Context) -> StepDecision:
        VISIT_STATE.set(context, "expired")
        return graceful_complete("expired")


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Start the separately tracked visit and observe its result."
class StartVisit(Step[Application]):
    def __init__(self, client: AsyncClient, visit_flow: HomeVisit) -> None:
        self.client, self.visit_flow = client, visit_flow

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        visit = Visit(input.visit_number, input.visit_result)
        await self.client.start_flow(self.visit_flow, visit.visit_number, visit, visit_options(visit))
        STATE.set(context, replace(STATE.get(context), status="home_visit"))
        return go_to_many(StepMovement.of(ObserveVisit, input), StepMovement.of(AwaitVisit, input))


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Observe the independent visit without occupying a wait condition."
class ObserveVisit(Step[Application]):
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=22), heartbeat_timeout=timedelta(minutes=1))

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        while True:
            try:
                result = await self.client.wait_for_flow(input.visit_number, timeout=timedelta(seconds=20))
                if result.status == FlowStatus.COMPLETED:
                    VISIT_DONE.publish(context, result.single_output(str))
                else:
                    VISIT_DONE.publish(context, "visit_unavailable")
                return dead_end()
            except LongPollTimeoutError:
                await context.heartbeat("waiting")


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Choose withdrawal ahead of a simultaneous visit result."
class AwaitVisit(Step[Application]):
    def wait_for(self, context: Context, input: Application) -> Wait:
        return Wait.any_of(WITHDRAW.for_one(), VISIT_DONE.for_one())

    def execute(self, context: Context, input: Application) -> StepDecision:
        if WITHDRAW.results(context):
            return go_to(StopVisit, input)
        result = VISIT_DONE.results(context)[0]
        if result == "pass":
            STATE.set(context, replace(STATE.get(context), status="awaiting_counselor"))
            return go_to(AwaitCounselor, input)
        status = "declined" if result == "fail" else result
        return go_to(FinishApplication, Finish(input, status))


@dataclass(frozen=True)
class Finish:
    application: Application
    status: str


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Wait for a counselor decision or withdrawal."
class AwaitCounselor(Step[Application]):
    def wait_for(self, context: Context, input: Application) -> Wait:
        return Wait.any_of(WITHDRAW.for_one(), DECISION.for_one())

    def execute(self, context: Context, input: Application) -> StepDecision:
        if WITHDRAW.results(context):
            return go_to(StopVisit, input)
        return go_to(FinishApplication, Finish(input, "approved" if DECISION.results(context)[0] else "declined"))


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Commit the outcome only if no withdrawal is pending."
class FinishApplication(Step[Finish]):
    def execute(self, context: Context, input: Finish) -> StepDecision:
        STATE.set(context, replace(STATE.get(context), status=input.status))
        return force_complete_if_channels_empty(input.status,
            StepMovement.of(StopVisit, input.application), WITHDRAW)


# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Stop the visit and record its number before closing the application."
class StopVisit(Step[Application]):
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        try:
            await self.client.stop_flow(input.visit_number)
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
            pass
        STATE.set(context, replace(STATE.get(context), status="withdrawn", stopped_visit_number=input.visit_number))
        return graceful_complete("withdrawn").with_canceling_steps(ObserveVisit)


class AdoptionApplication(Flow[Application]):
    def __init__(self, client: AsyncClient, visit_flow: HomeVisit) -> None:
        self.start = StartVisit(client, visit_flow)
        self.observe = ObserveVisit(client)
        self.await_visit = AwaitVisit()
        self.await_counselor = AwaitCounselor()
        self.finish = FinishApplication()
        self.stop = StopVisit(client)

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.start).other_steps(self.observe, self.await_visit, self.await_counselor, self.finish, self.stop)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, WITHDRAW, DECISION, VISIT_DONE)

    @rpc
    def withdraw_application(self, context: Context) -> None:
        WITHDRAW.publish(context, True)

    @rpc
    def decide_application(self, context: Context, approved: bool) -> RPCResult[bool]:
        state = STATE.get(context)
        if state is None or state.status != "awaiting_counselor":
            return RPCResult(False)
        DECISION.publish(context, approved)
        return RPCResult(True)

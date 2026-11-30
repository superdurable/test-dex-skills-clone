import hashlib
import json
from dataclasses import asdict, dataclass
from datetime import timedelta
from urllib.parse import quote

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    force_complete,
    go_to,
    rpc,
)

from .visit import POLL_INTERVAL, RPC_TIMEOUT, VisitJobs, VisitRequest, VisitRun, visit_poll_delay

DECISION_WINDOW = timedelta(seconds=1)
CLOSED_APPLICATION = {"approved", "declined", "withdrawn"}


@dataclass(frozen=True)
class AdoptionRequest:
    application_number: str
    applicant: str
    animal: str

    def home_visit(self) -> VisitRequest:
        return VisitRequest(
            f"adoption-{self.application_number}", self.application_number, self.applicant, self.animal
        )


@dataclass(frozen=True)
class StopCheck:
    visit: VisitRun
    accepted: bool


APPLICATION = Attribute("adoption-request", AdoptionRequest)
APPLICATION_STATUS = Attribute("adoption-status", str)
CLAIMED_VISIT = Attribute("claimed-home-visit", VisitRun)
VISIT_OUTCOME = Attribute("home-visit-outcome", str)
STOPPED_VISIT = Attribute("stopped-visit-number", str)
APPLICATION_LOCKS = (APPLICATION_STATUS.lock(),)
APPLICATION_TRANSITION = StepOptions(execute_lock_attributes=APPLICATION_LOCKS)


def application_flow_id(application_number: str) -> str:
    return f"adoption-application-{quote(application_number, safe='')}"


def request_key(kind: str, request: AdoptionRequest | VisitRequest) -> str:
    payload = json.dumps(asdict(request), sort_keys=True).encode()
    return f"{kind}:{hashlib.sha256(payload).hexdigest()}"


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start or claim the home visit and persist its exact run ID."
class StartHomeVisit(Step[AdoptionRequest]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    async def execute(self, context: AsyncContext, input: AdoptionRequest) -> StepDecision:
        if APPLICATION_STATUS.get(context) == "withdrawing":
            return go_to(ApplyVisitResult, "skipped")
        request = input.home_visit()
        visit = await self.visits.start_or_claim(request, request_key("application-visit", request))
        if visit is None:
            return go_to(ApplyVisitResult, "visit_number_conflict")
        CLAIMED_VISIT.set(context, visit)
        return go_to(ApplyVisitResult, "running")


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Reconcile the lifecycle and business result of the claimed visit run."
class TrackHomeVisit(Step[VisitRun]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    def wait_for(self, context: Context, input: VisitRun) -> Wait:
        return Wait.until(Timer.by_duration(visit_poll_delay(context.flow_started_at)))

    async def execute(self, context: AsyncContext, input: VisitRun) -> StepDecision:
        status = await self.visits.outcome(input)
        if status is None:
            return go_to(TrackHomeVisit, input)
        return go_to(ApplyVisitResult, status)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Open counselor review after a pass or propose a decline after an unsuccessful visit."
class ApplyVisitResult(Step[str]):
    def get_step_options(self) -> StepOptions:
        return APPLICATION_TRANSITION

    def execute(self, context: Context, input: str) -> StepDecision:
        if APPLICATION_STATUS.get(context) == "withdrawing":
            visit = CLAIMED_VISIT.get(context)
            if visit is not None:
                return go_to(RequestVisitStop, visit)
            return go_to(CloseWithdrawal, None)
        if input == "running":
            APPLICATION_STATUS.set(context, "awaiting_visit")
            return go_to(TrackHomeVisit, CLAIMED_VISIT.get(context))

        VISIT_OUTCOME.set(context, input)
        if input == "pass":
            APPLICATION_STATUS.set(context, "awaiting_counselor")
            return dead_end()
        return go_to(FinalizeDecision, "declined")


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Commit the outcome after giving a concurrent withdrawal priority."
class FinalizeDecision(Step[str]):
    def get_step_options(self) -> StepOptions:
        return APPLICATION_TRANSITION

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(DECISION_WINDOW))

    def execute(self, context: Context, input: str) -> StepDecision:
        if APPLICATION_STATUS.get(context) == "withdrawing":
            return dead_end()
        APPLICATION_STATUS.set(context, input)
        return force_complete(input)


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Request a stop on the claimed visit run."
class RequestVisitStop(Step[VisitRun]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    async def execute(self, context: AsyncContext, input: VisitRun) -> StepDecision:
        reply = await self.visits.stop(input, f"withdraw-visit:{context.run_id}")
        return go_to(ConfirmVisitStop, StopCheck(input, reply == "stopping"))


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Wait for the visit to finish cancelling before closing the withdrawal."
class ConfirmVisitStop(Step[StopCheck]):
    def __init__(self, visits: VisitJobs) -> None:
        self.visits = visits

    def wait_for(self, context: Context, input: StopCheck) -> Wait:
        return Wait.until(Timer.by_duration(POLL_INTERVAL))

    async def execute(self, context: AsyncContext, input: StopCheck) -> StepDecision:
        status = await self.visits.outcome(input.visit)
        if status is None:
            return go_to(ConfirmVisitStop, input)
        if status == "unavailable" and input.accepted:
            raise RuntimeError(f"Stop outcome unavailable for visit {input.visit.visit_number}")
        VISIT_OUTCOME.set(context, status)
        if input.accepted and status in {"cancelled", "timed_out"}:
            return go_to(CloseWithdrawal, input.visit.visit_number)
        return go_to(CloseWithdrawal, None)


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Record the withdrawal and the number of the visit stopped, if any."
class CloseWithdrawal(Step[str | None]):
    def get_step_options(self) -> StepOptions:
        return APPLICATION_TRANSITION

    def execute(self, context: Context, input: str | None) -> StepDecision:
        if input is not None:
            STOPPED_VISIT.set(context, input)
        APPLICATION_STATUS.set(context, "withdrawn")
        return force_complete("withdrawn")


class AdoptionApplicationFlow(Flow[AdoptionRequest]):
    def __init__(self, visits: VisitJobs) -> None:
        self.start_visit = StartHomeVisit(visits)
        self.track_visit = TrackHomeVisit(visits)
        self.apply_result = ApplyVisitResult()
        self.finalize_decision = FinalizeDecision()
        self.request_stop = RequestVisitStop(visits)
        self.confirm_stop = ConfirmVisitStop(visits)
        self.close_withdrawal = CloseWithdrawal()

    def get_steps(self) -> StepList[AdoptionRequest]:
        return StepList.start_step(self.start_visit).other_steps(
            self.track_visit, self.apply_result, self.finalize_decision,
            self.request_stop, self.confirm_stop, self.close_withdrawal,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION, APPLICATION_STATUS, CLAIMED_VISIT, VISIT_OUTCOME, STOPPED_VISIT
        )

    @rpc(timeout=RPC_TIMEOUT, lock_attributes=APPLICATION_LOCKS)
    def submit_counselor_decision(self, context: Context, approve: bool) -> RPCResult[str]:
        status = APPLICATION_STATUS.get(context)
        if status != "awaiting_counselor":
            return RPCResult(status)
        outcome = "approved" if approve else "declined"
        APPLICATION_STATUS.set(context, "decision_pending")
        return RPCResult("decision_pending", next_steps=(StepMovement.of(FinalizeDecision, outcome),))

    @rpc(timeout=RPC_TIMEOUT, lock_attributes=APPLICATION_LOCKS)
    def withdraw_application(self, context: Context) -> RPCResult[str]:
        status = APPLICATION_STATUS.get(context)
        if status == "withdrawing" or status in CLOSED_APPLICATION:
            return RPCResult(status)
        APPLICATION_STATUS.set(context, "withdrawing")
        visit = CLAIMED_VISIT.get(context)
        if visit is None and status == "starting_visit":
            # Launch may already be in flight. Its successor checks the withdrawal.
            return RPCResult("withdrawing")
        if visit is not None and status in {"starting_visit", "awaiting_visit"}:
            movement = StepMovement.of(RequestVisitStop, visit)
        else:
            movement = StepMovement.of(CloseWithdrawal, None)
        return RPCResult("withdrawing", next_steps=(movement,)).with_canceling_steps(
            TrackHomeVisit, ApplyVisitResult, FinalizeDecision
        )


async def start_application(
    client: AsyncClient, flow: AdoptionApplicationFlow, request: AdoptionRequest
) -> str:
    options = StartFlowOptions(
        request_id=request_key("application", request), ignore_already_started=True
    ).with_attribute(APPLICATION, request).with_attribute(APPLICATION_STATUS, "starting_visit")
    return await client.start_flow(flow, application_flow_id(request.application_number), request, options)


async def read_application(client: AsyncClient, application_number: str) -> dict[str, object]:
    flow_id = application_flow_id(application_number)
    lifecycle = await client.describe_flow(flow_id)
    values = await client.get_attributes(
        flow_id, APPLICATION, APPLICATION_STATUS, CLAIMED_VISIT, VISIT_OUTCOME, STOPPED_VISIT,
    )
    request = values[APPLICATION]
    visit = values.get(CLAIMED_VISIT)
    return {
        **asdict(request),
        "status": values[APPLICATION_STATUS],
        "dex_status": lifecycle.status.value,
        "visit_number": request.home_visit().visit_number,
        "visit_run_id": visit.run_id if visit is not None else None,
        "visit_outcome": values.get(VISIT_OUTCOME),
        "stopped_visit_number": values.get(STOPPED_VISIT),
    }

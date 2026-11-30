from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from math import ceil
from urllib.parse import quote

import httpx
from dex import (
    AsyncContext, Attribute, Context, Flow, IdReusePolicy, PersistenceSchema,
    RPCResult, RetryPolicy, StartFlowOptions, Step, StepDecision, StepList,
    StepMovement, StepOptions, Timer, Wait, dead_end, force_complete, go_to,
    go_to_many, rpc,
)

VISIT_LIMIT = timedelta(days=21)
VISIT_DONE = frozenset({"pass", "fail", "cancelled", "expired"})


def poll_delay(context: Context) -> timedelta:
    age = datetime.now(UTC) - context.flow_started_at
    interval = 2 if age < timedelta(minutes=1) else 60
    return timedelta(seconds=interval)


@dataclass(frozen=True)
class Visit:
    visit_number: str
    application_number: str | None = None
    applicant: str | None = None
    animal: str | None = None
    application_run_id: str | None = None


@dataclass(frozen=True)
class VisitState:
    visit: Visit
    status: str = "starting"
    stop_reason: str | None = None
    start_request_id: str = ""
    is_retry: bool = False


@dataclass(frozen=True)
class VisitSnapshot:
    run_id: str
    state: VisitState


@dataclass(frozen=True)
class CancelRequest:
    visit: Visit
    booking_phase: str
    reason: str


VISIT_STATE = Attribute("home-visit-state", VisitState)
SERVICE_CALL = StepOptions(
    execute_method_timeout=timedelta(seconds=45),
    heartbeat_timeout=timedelta(seconds=45),
    execute_retry=RetryPolicy(total_duration=timedelta(days=22)),
)


def visit_flow_id(number: str) -> str:
    return f"visit-{quote(number, safe='')}"


def visit_options(visit: Visit, request_id: str, *, retry: bool = False) -> StartFlowOptions:
    return StartFlowOptions(
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING if retry else IdReusePolicy.DISALLOW,
    ).with_attribute(VISIT_STATE, VisitState(visit, start_request_id=request_id, is_retry=retry))


class VisitService:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def book(self, visit: Visit, run_id: str) -> str:
        fields = {
            "visit_number": visit.visit_number,
            "reference": f"home-visit:{run_id}",
            "application_number": visit.application_number,
            "applicant": visit.applicant,
            "animal": visit.animal,
        }
        return await self.request(
            "POST", "/visits/home-visits",
            json={key: value for key, value in fields.items() if value is not None},
        )

    async def status(self, visit: Visit) -> str:
        return await self.request("GET", self.path(visit))

    async def cancel(self, visit: Visit) -> str:
        return await self.request("POST", f"{self.path(visit)}/cancellation")

    @staticmethod
    def path(visit: Visit) -> str:
        return f"/visits/home-visits/{quote(visit.visit_number, safe='')}"

    async def request(self, method: str, path: str, **kwargs) -> str:
        response = await self.http.request(method, path, **kwargs)
        response.raise_for_status()
        status = response.json()["status"]
        if status not in {"scheduled", "pass", "fail", "cancelled"}:
            raise ValueError(f"Unrecognized home visit service status {status!r}")
        return status


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Admit the booking and start the independent 21-day deadline."
class BeginVisit(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: Visit) -> StepDecision:
        VISIT_STATE.set(context, replace(VISIT_STATE.get(context), status="booking"))
        return go_to_many(StepMovement.of(BookVisit, input), StepMovement.of(VisitDeadline, input))


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Book the visit using the same reference for every attempt of this run."
class BookVisit(Step[Visit]):
    def __init__(self, service: VisitService):
        self.service = service

    def get_step_options(self) -> StepOptions:
        return SERVICE_CALL

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        await self.service.book(input, context.run_id)
        return go_to(RecordScheduled, input)


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Record that the booking request has settled."
class RecordScheduled(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: Visit) -> StepDecision:
        VISIT_STATE.set(context, replace(VISIT_STATE.get(context), status="scheduled"))
        return go_to(PollVisit, input)


# dex:group group-id:result group-label:"Visit result"
# dex:explanation text:"Poll the service until the visit ends."
class PollVisit(Step[Visit]):
    def __init__(self, service: VisitService):
        self.service = service

    def get_step_options(self) -> StepOptions:
        return SERVICE_CALL

    def wait_for(self, context: Context, input: Visit) -> Wait:
        return Wait.until(Timer.by_duration(poll_delay(context)))

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        status = await self.service.status(input)
        if status == "scheduled":
            return go_to(PollVisit, input)
        return go_to(RecordVisitResult, status)


# dex:group group-id:result group-label:"Visit result"
# dex:explanation text:"Store the provider's terminal visit result."
class RecordVisitResult(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = replace(VISIT_STATE.get(context), status=input)
        VISIT_STATE.set(context, state)
        return force_complete(state)


# dex:group group-id:stop group-label:"Stop visit"
# dex:explanation text:"Request cancellation at the visit's 21-day deadline."
class VisitDeadline(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def wait_for(self, context: Context, input: Visit) -> Wait:
        remaining = context.flow_started_at + VISIT_LIMIT - datetime.now(UTC)
        delay = timedelta(seconds=max(0, ceil(remaining.total_seconds())))
        return Wait.until(Timer.by_duration(delay, condition_id="visit-deadline"))

    def execute(self, context: Context, input: Visit) -> StepDecision:
        state = VISIT_STATE.get(context)
        if state.status == "stopping":
            return dead_end()
        VISIT_STATE.set(context, replace(state, status="stopping", stop_reason="deadline"))
        return go_to(CancelVisit, CancelRequest(input, state.status, "deadline")).with_canceling_steps(
            BookVisit, RecordScheduled, PollVisit, RecordVisitResult,
        )


# dex:group group-id:stop group-label:"Stop visit"
# dex:explanation text:"Cancel the provider booking and settle any in-flight booking reference."
class CancelVisit(Step[CancelRequest]):
    def __init__(self, service: VisitService):
        self.service = service

    def get_step_options(self) -> StepOptions:
        return SERVICE_CALL

    async def execute(self, context: AsyncContext, input: CancelRequest) -> StepDecision:
        status = "cancelled"
        if input.booking_phase != "starting":
            status = await self.service.cancel(input.visit)
        if input.booking_phase == "booking":
            # The first cancellation protects a late booking. Settling the reference
            # also handles a retry run whose first cancellation saw an older booking.
            await self.service.book(input.visit, context.run_id)
            status = await self.service.cancel(input.visit)
        if status == "scheduled":
            raise RuntimeError("The home visit service has not confirmed cancellation")
        if status == "cancelled" and input.reason == "deadline":
            status = "expired"
        return go_to(RecordVisitResult, status)


class HomeVisitFlow(Flow[Visit]):
    def __init__(self, service: VisitService):
        self.begin_visit = BeginVisit()
        self.book_visit = BookVisit(service)
        self.record_scheduled = RecordScheduled()
        self.poll_visit = PollVisit(service)
        self.record_visit_result = RecordVisitResult()
        self.visit_deadline = VisitDeadline()
        self.cancel_visit = CancelVisit(service)

    def get_steps(self) -> StepList[Visit]:
        return StepList.start_step(self.begin_visit).other_steps(
            self.book_visit, self.record_scheduled, self.poll_visit, self.record_visit_result,
            self.visit_deadline, self.cancel_visit,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_STATE)

    @rpc
    def read_visit(self, context: Context) -> RPCResult[VisitSnapshot]:
        return RPCResult(VisitSnapshot(context.run_id, VISIT_STATE.get(context)))

    @rpc(lock_attributes=(VISIT_STATE.lock(),))
    def stop_visit(self, context: Context, reason: str) -> RPCResult[VisitState]:
        state = VISIT_STATE.get(context)
        if state.status == "stopping" or state.status in VISIT_DONE:
            return RPCResult(state)
        if reason not in {"operator", "withdrawal"}:
            raise ValueError("Invalid visit stop reason")
        stopping = replace(state, status="stopping", stop_reason=reason)
        VISIT_STATE.set(context, stopping)
        phase = "booking" if state.status == "starting" and not state.is_retry else state.status
        return RPCResult(stopping, next_steps=(
            StepMovement.of(CancelVisit, CancelRequest(state.visit, phase, reason)),
        )).with_canceling_steps(
            BeginVisit, BookVisit, RecordScheduled, PollVisit, RecordVisitResult, VisitDeadline,
        )

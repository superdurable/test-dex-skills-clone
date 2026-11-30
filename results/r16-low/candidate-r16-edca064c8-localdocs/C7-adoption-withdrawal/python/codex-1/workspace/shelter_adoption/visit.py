from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import httpx
from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Context,
    Flow,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    RPCInvokeOptions,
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

VISIT_LIMIT = timedelta(days=21)
POLL_INTERVAL = timedelta(seconds=2)
RPC_TIMEOUT = timedelta(seconds=5)
VISIT_RESULTS = {"pass", "fail", "cancelled", "timed_out"}


@dataclass(frozen=True)
class VisitRequest:
    visit_number: str
    application_number: str | None = None
    applicant: str | None = None
    animal: str | None = None


@dataclass(frozen=True)
class VisitRun:
    visit_number: str
    run_id: str


@dataclass(frozen=True)
class VisitSnapshot:
    request: VisitRequest
    status: str
    start_request_id: str


@dataclass(frozen=True)
class Cancellation:
    previous_status: str
    outcome: str


VISIT_REQUEST = Attribute("visit-request", VisitRequest)
VISIT_START_REQUEST_ID = Attribute("visit-start-request-id", str)
VISIT_STATUS = Attribute("visit-status", str)
VISIT_LOCKS = (VISIT_STATUS.lock(),)
VISIT_TRANSITION = StepOptions(execute_lock_attributes=VISIT_LOCKS)


def visit_flow_id(visit_number: str) -> str:
    return f"home-visit-{quote(visit_number, safe='')}"


def visit_poll_delay(started_at: datetime) -> timedelta:
    age = datetime.now(timezone.utc) - started_at
    if age < timedelta(minutes=1):
        return POLL_INTERVAL
    if age < timedelta(hours=1):
        return timedelta(seconds=30)
    return timedelta(minutes=5)


class VisitService:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    @staticmethod
    def path(visit_number: str) -> str:
        return f"/visits/home-visits/{quote(visit_number, safe='')}"

    async def book(self, request: VisitRequest, run_id: str) -> str:
        payload = {key: value for key, value in asdict(request).items() if value is not None}
        payload["reference"] = f"dex-home-visit:{run_id}"
        response = await self.http.post("/visits/home-visits", json=payload)
        return self.status_from(response, {"scheduled", "pass", "fail", "cancelled"})

    async def status(self, visit_number: str) -> str:
        response = await self.http.get(self.path(visit_number))
        return self.status_from(response, {"scheduled", "pass", "fail", "cancelled"})

    async def cancel(self, visit_number: str) -> str:
        response = await self.http.post(f"{self.path(visit_number)}/cancellation")
        return self.status_from(response, {"pass", "fail", "cancelled"})

    @staticmethod
    def status_from(response: httpx.Response, allowed: set[str]) -> str:
        response.raise_for_status()
        status = response.json()["status"]
        if status not in allowed:
            raise ValueError(f"Unexpected home visit service status {status!r}")
        return status


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Record that the visit may be booked with the provider."
class AuthorizeBooking(Step[VisitRequest]):
    def get_step_options(self) -> StepOptions:
        return VISIT_TRANSITION

    def execute(self, context: Context, input: VisitRequest) -> StepDecision:
        VISIT_STATUS.set(context, "booking")
        return go_to(BookVisit, input)


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Book the home visit with a reference unique to the Dex run."
class BookVisit(Step[VisitRequest]):
    def __init__(self, service: VisitService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RecoverVisit)

    async def execute(self, context: AsyncContext, input: VisitRequest) -> StepDecision:
        status = await self.service.book(input, context.run_id)
        return go_to(RecordVisitProgress, status)


# dex:group group-id:result group-label:"Visit result"
# dex:explanation text:"Read the provider status on a durable polling timer."
class PollVisit(Step[VisitRequest]):
    def __init__(self, service: VisitService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RecoverVisit)

    def wait_for(self, context: Context, input: VisitRequest) -> Wait:
        return Wait.until(Timer.by_duration(visit_poll_delay(context.flow_started_at)))

    async def execute(self, context: AsyncContext, input: VisitRequest) -> StepDecision:
        status = await self.service.status(input.visit_number)
        return go_to(RecordVisitProgress, status)


# dex:group group-id:result group-label:"Visit result"
# dex:explanation text:"Save the latest status and close the run when the visit ends."
class RecordVisitProgress(Step[str]):
    def get_step_options(self) -> StepOptions:
        return VISIT_TRANSITION

    def execute(self, context: Context, input: str) -> StepDecision:
        VISIT_STATUS.set(context, input)
        if input == "scheduled":
            return go_to(PollVisit, VISIT_REQUEST.get(context))
        return force_complete(input)


# dex:group group-id:result group-label:"Visit result"
# dex:explanation text:"Resolve a possibly scheduled visit after the provider retry budget expires."
class RecoverVisit(Step[VisitRequest]):
    def get_step_options(self) -> StepOptions:
        return VISIT_TRANSITION

    def execute(self, context: Context, input: VisitRequest) -> StepDecision:
        previous = VISIT_STATUS.get(context)
        if previous == "stopping":
            return dead_end()
        VISIT_STATUS.set(context, "stopping")
        return go_to(CancelVisit, Cancellation(previous, "cancelled"))


# dex:group group-id:cancellation group-label:"Cancellation"
# dex:explanation text:"Cancel the provider booking and record the confirmed outcome."
class CancelVisit(Step[Cancellation]):
    def __init__(self, service: VisitService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        # Let any provider call from an interrupted attempt finish before retrying
        # a cancellation addressed by number. The HTTP timeout is ten seconds.
        return StepOptions(execute_retry=RetryPolicy(
            initial_interval=timedelta(seconds=15), total_duration=VISIT_LIMIT
        ))

    async def execute(self, context: AsyncContext, input: Cancellation) -> StepDecision:
        status = "cancelled"
        if input.previous_status != "pending":
            request = VISIT_REQUEST.get(context)
            status = await self.service.cancel(request.visit_number)
            if input.previous_status == "booking":
                # A cancelled worker call may still arrive. Resolve that same reference
                # before closure so it cannot book after this run has been replaced.
                await self.service.book(request, context.run_id)
                status = await self.service.status(request.visit_number)
                if status == "scheduled":
                    status = await self.service.cancel(request.visit_number)

        outcome = input.outcome if status == "cancelled" else status
        return go_to(RecordVisitProgress, outcome)


class HomeVisitFlow(Flow[VisitRequest]):
    def __init__(self, service: VisitService) -> None:
        self.authorize = AuthorizeBooking()
        self.book = BookVisit(service)
        self.poll = PollVisit(service)
        self.record = RecordVisitProgress()
        self.recover = RecoverVisit()
        self.cancel = CancelVisit(service)

    def get_steps(self) -> StepList[VisitRequest]:
        return StepList.start_step(self.authorize).other_steps(
            self.book, self.poll, self.record, self.recover, self.cancel
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_REQUEST, VISIT_STATUS, VISIT_START_REQUEST_ID)

    @rpc(timeout=RPC_TIMEOUT)
    def read_visit(self, context: Context) -> RPCResult[VisitSnapshot]:
        return RPCResult(VisitSnapshot(
            VISIT_REQUEST.get(context), VISIT_STATUS.get(context), VISIT_START_REQUEST_ID.get(context)
        ))

    @rpc(timeout=RPC_TIMEOUT, lock_attributes=VISIT_LOCKS)
    def stop_visit(self, context: Context) -> RPCResult[str]:
        previous = VISIT_STATUS.get(context)
        if previous == "stopping" or previous in VISIT_RESULTS:
            return RPCResult(previous)
        VISIT_STATUS.set(context, "stopping")
        return RPCResult(
            "stopping",
            next_steps=(StepMovement.of(CancelVisit, Cancellation(previous, "cancelled")),),
        ).with_canceling_steps(
            AuthorizeBooking, BookVisit, PollVisit, RecordVisitProgress, RecoverVisit
        )

    def handle_timeout(self, context: Context) -> StepDecision:
        previous = VISIT_STATUS.get(context)
        if previous == "stopping" or previous in VISIT_RESULTS:
            return dead_end()
        VISIT_STATUS.set(context, "stopping")
        return go_to(CancelVisit, Cancellation(previous, "timed_out")).with_canceling_steps(
            AuthorizeBooking, BookVisit, PollVisit, RecordVisitProgress, RecoverVisit
        )


class VisitJobs:
    def __init__(self, flow: HomeVisitFlow) -> None:
        self.flow = flow
        self.client: AsyncClient

    async def start(self, request: VisitRequest, request_id: str, *, retry: bool = False) -> VisitRun:
        flow_id = visit_flow_id(request.visit_number)
        policy = IdReusePolicy.ALLOW_IF_NOT_RUNNING if retry else IdReusePolicy.DISALLOW
        options = StartFlowOptions(
            request_id=request_id,
            ignore_already_started=True,
            id_reuse_policy=policy,
            timeout=VISIT_LIMIT,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            timeout_handler_options=FlowTimeoutHandlerOptions(
                method_timeout=RPC_TIMEOUT, lock_attributes=VISIT_LOCKS
            ),
        ).with_attribute(VISIT_REQUEST, request).with_attribute(
            VISIT_STATUS, "pending"
        ).with_attribute(VISIT_START_REQUEST_ID, request_id)
        run_id = await self.client.start_flow(self.flow, flow_id, request, options)
        return VisitRun(request.visit_number, run_id)

    async def start_or_claim(self, request: VisitRequest, request_id: str) -> VisitRun | None:
        try:
            return await self.start(request, request_id)
        except FlowAlreadyStartedError:
            info = await self.client.describe_flow(visit_flow_id(request.visit_number))
            ref = VisitRun(request.visit_number, info.run_id)
            try:
                snapshot = await self.read(ref)
            except FlowNotActiveOrNotFoundError:
                return None
            return ref if snapshot.request == request else None

    async def read(self, ref: VisitRun) -> VisitSnapshot:
        return await self.client.invoke_rpc(
            self.flow.read_visit, visit_flow_id(ref.visit_number), run_id=ref.run_id
        )

    async def outcome(self, ref: VisitRun) -> str | None:
        # The Python SDK's summary targets the latest run. A closed run is required
        # before another run can replace it. Read business state by exact run ID.
        try:
            info = await self.client.describe_flow(visit_flow_id(ref.visit_number))
            if info.run_id == ref.run_id and info.status == FlowStatus.RUNNING:
                return None
            snapshot = await self.read(ref)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return "unavailable"
        return snapshot.status if snapshot.status in VISIT_RESULTS else "unavailable"

    async def stop(self, ref: VisitRun, request_id: str) -> str:
        try:
            return await self.client.invoke_rpc(
                self.flow.stop_visit,
                visit_flow_id(ref.visit_number),
                run_id=ref.run_id,
                options=RPCInvokeOptions(request_id=request_id),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            return "closing"

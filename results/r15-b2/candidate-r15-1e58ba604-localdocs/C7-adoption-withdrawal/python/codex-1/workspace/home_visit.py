from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema, RPCResult, StartFlowOptions,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end,
    force_complete, go_to, rpc,
)

QUICK_POLL_INTERVAL = timedelta(seconds=2)
VISIT_LIMIT = timedelta(days=21)
LIVE_VISIT_STATES = {"held", "ready", "booking", "scheduled", "stopping"}


@dataclass(frozen=True)
class Visit:
    visit_number: str
    application_number: str | None = None
    applicant: str | None = None
    animal: str | None = None


@dataclass(frozen=True)
class VisitProgress:
    status: str
    provider_status: str | None = None


@dataclass(frozen=True)
class VisitSnapshot:
    visit: Visit
    progress: VisitProgress


@dataclass(frozen=True)
class VisitStop:
    reason: str
    phase: str


VISIT = Attribute("visit", Visit)
VISIT_PROGRESS = Attribute("visit-progress", VisitProgress)
RELEASE = Channel("release-for-booking", bool)
VISIT_LOCK = (VISIT_PROGRESS.lock(),)


def visit_poll_interval(started_at: datetime) -> timedelta:
    if datetime.now(UTC) - started_at < timedelta(minutes=1):
        return QUICK_POLL_INTERVAL
    return timedelta(minutes=1)


def visit_id(number: str) -> str:
    return "visit-" + quote(number, safe="")


def visit_options(visit: Visit, request_id: str, *, held: bool = False,
                  reopen: bool = False) -> StartFlowOptions:
    return StartFlowOptions(
        timeout=VISIT_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        timeout_handler_options=FlowTimeoutHandlerOptions(lock_attributes=VISIT_LOCK),
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING if reopen else IdReusePolicy.DISALLOW,
    ).with_attribute(VISIT, visit).with_attribute(
        VISIT_PROGRESS, VisitProgress("held" if held else "ready")
    )


class VisitService:
    def __init__(self, http: httpx.AsyncClient, base_url: str):
        self.http = http
        self.base_url = base_url.rstrip("/") + "/visits/home-visits"

    async def book(self, visit: Visit, reference: str) -> str:
        body = {key: value for key, value in asdict(visit).items() if value is not None}
        return await self.request("POST", self.base_url, json={**body, "reference": reference})

    async def status(self, number: str) -> str:
        return await self.request("GET", self.url(number))

    async def cancel(self, number: str) -> str:
        return await self.request("POST", self.url(number) + "/cancellation")

    def url(self, number: str) -> str:
        return f"{self.base_url}/{quote(number, safe='')}"

    async def request(self, method: str, url: str, **kwargs) -> str:
        response = await self.http.request(method, url, **kwargs)
        response.raise_for_status()
        status = response.json()["status"]
        if status not in {"scheduled", "pass", "fail", "cancelled"}:
            raise ValueError(f"Unexpected visit service status: {status!r}")
        return status


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Wait for release and record that the visit may be booked."
class BeginBooking(Step[Visit]):
    def wait_for(self, context: Context, input: Visit) -> Wait:
        if VISIT_PROGRESS.get(context).status == "held":
            return Wait.until(RELEASE.for_one())
        return Wait.skip_immediately()

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=VISIT_LOCK)

    def execute(self, context: Context, input: Visit) -> StepDecision:
        if VISIT_PROGRESS.get(context).status != "ready":
            return dead_end()
        VISIT_PROGRESS.set(context, VisitProgress("booking"))
        return go_to(BookVisit, input)


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Book the visit using a reference that is stable across attempts."
class BookVisit(Step[Visit]):
    def __init__(self, service: VisitService):
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RecoverVisit)

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        status = await self.service.book(input, str(context.run_id))
        return go_to(RecordVisit, status)


# dex:group group-id:outcome group-label:"Visit outcome"
# dex:explanation text:"Record a terminal provider result or continue checking a scheduled visit."
class RecordVisit(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=VISIT_LOCK)

    def execute(self, context: Context, input: str) -> StepDecision:
        if VISIT_PROGRESS.get(context).status == "stopping":
            return dead_end()
        VISIT_PROGRESS.set(context, VisitProgress(input, input))
        if input == "scheduled":
            return go_to(PollVisit, VISIT.get(context))
        return force_complete(input)


# dex:group group-id:outcome group-label:"Visit outcome"
# dex:explanation text:"Read the provider status after a durable polling delay."
class PollVisit(Step[Visit]):
    def __init__(self, service: VisitService):
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RecoverVisit)

    def wait_for(self, context: Context, input: Visit) -> Wait:
        return Wait.until(Timer.by_duration(visit_poll_interval(context.flow_started_at)))

    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        status = await self.service.status(input.visit_number)
        return go_to(RecordVisit, status)


# dex:group group-id:outcome group-label:"Visit outcome"
# dex:explanation text:"Clean up a booking after a provider operation exhausts its retries."
class RecoverVisit(Step[Visit]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=VISIT_LOCK)

    def execute(self, context: Context, input: Visit) -> StepDecision:
        phase = VISIT_PROGRESS.get(context).status
        if phase == "stopping":
            return dead_end()
        VISIT_PROGRESS.set(context, VisitProgress("stopping"))
        return go_to(CancelVisit, VisitStop("failed", phase))


# dex:group group-id:stop group-label:"Stop visit"
# dex:explanation text:"Cancel any active provider booking and record the visit outcome."
class CancelVisit(Step[VisitStop]):
    def __init__(self, service: VisitService):
        self.service = service

    async def execute(self, context: AsyncContext, input: VisitStop) -> StepDecision:
        provider_status = None
        visit = VISIT.get(context)
        if input.phase in {"booking", "scheduled"}:
            provider_status = await self.service.cancel(visit.visit_number)
        if input.phase == "booking":
            # Settle a possibly in-flight booking with this exact reference.
            # This also uses up a pre-booking cancellation before a later retry.
            await self.service.book(visit, str(context.run_id))
            provider_status = await self.service.cancel(visit.visit_number)
        if provider_status == "scheduled":
            raise RuntimeError("The provider still reports a scheduled visit")
        outcome = provider_status if provider_status in {"pass", "fail"} else input.reason
        VISIT_PROGRESS.set(context, VisitProgress(outcome, provider_status))
        return force_complete(outcome)


class HomeVisitFlow(Flow[Visit]):
    def __init__(self, service: VisitService):
        self.begin = BeginBooking()
        self.book = BookVisit(service)
        self.poll = PollVisit(service)
        self.record = RecordVisit()
        self.recover = RecoverVisit()
        self.cancel = CancelVisit(service)

    def get_steps(self) -> StepList[Visit]:
        return StepList.start_step(self.begin).other_steps(
            self.book, self.poll, self.record, self.recover, self.cancel
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT, VISIT_PROGRESS, RELEASE)

    @rpc
    def read_visit(self, context: Context) -> RPCResult[VisitSnapshot]:
        return RPCResult(VisitSnapshot(VISIT.get(context), VISIT_PROGRESS.get(context)))

    @rpc(lock_attributes=VISIT_LOCK)
    def release_visit(self, context: Context) -> RPCResult[str]:
        phase = VISIT_PROGRESS.get(context).status
        if phase == "held":
            VISIT_PROGRESS.set(context, VisitProgress("ready"))
            RELEASE.publish(context, True)
            return RPCResult("ready")
        return RPCResult(phase)

    @rpc(lock_attributes=VISIT_LOCK)
    def stop_visit(self, context: Context) -> RPCResult[str]:
        phase = VISIT_PROGRESS.get(context).status
        if phase == "stopping" or phase not in LIVE_VISIT_STATES:
            return RPCResult(phase)
        VISIT_PROGRESS.set(context, VisitProgress("stopping"))
        return RPCResult(
            "stopping",
            next_steps=(StepMovement.of(CancelVisit, VisitStop("cancelled", phase)),),
        ).with_canceling_steps(BeginBooking, BookVisit, PollVisit, RecordVisit, RecoverVisit)

    def handle_timeout(self, context: Context) -> StepDecision:
        phase = VISIT_PROGRESS.get(context).status
        if phase == "stopping" or phase not in LIVE_VISIT_STATES:
            return dead_end()
        VISIT_PROGRESS.set(context, VisitProgress("stopping"))
        return go_to(CancelVisit, VisitStop("timed_out", phase)).with_canceling_steps(
            BeginBooking, BookVisit, PollVisit, RecordVisit, RecoverVisit
        )

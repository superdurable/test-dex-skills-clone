"""AdoptionApplicationFlow: one adoption application (Flow ID = application number).

Lifecycle: home visit -> counselor decision. Withdrawal is allowed until the decision is final and
outranks a visit result or counselor decision that has not yet been finalized.

The STATUS attribute is the single source of truth and is guarded by one lock. A visit result or
counselor decision only becomes final inside a locked Execute (no external calls under the lock);
the withdrawal RPC takes the same lock, so a withdrawal admitted before that Execute wins.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    PersistenceSchema, RPCInvokeOptions, RPCResult, Step, StepDecision, StepList, StepOptions,
    Timer, Wait, dead_end, go_to, graceful_complete, rpc,
)

from adoption.services import Services
from adoption.visit_flow import (
    VISIT_INFO, VISIT_RESULT as VISIT_RESULT_ATTR, HomeVisitFlow, VisitReport, VisitRequest,
    visit_start_options,
)

VISIT_PENDING = "visit_pending"
AWAITING_DECISION = "awaiting_decision"
APPROVED = "approved"
DECLINED = "declined"
WITHDRAWN = "withdrawn"
FINAL_STATUSES = (APPROVED, DECLINED, WITHDRAWN)

RECONCILE_INTERVAL = timedelta(minutes=10)


def visit_number_for(application_number: str) -> str:
    return f"visit-{application_number}"


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class VisitWatch:
    visit_number: str
    run_id: str
    result: str = ""  # "" = nothing learned yet


@dataclass(frozen=True)
class Decision:
    approve: bool
    counselor: str = ""
    note: str = ""


@dataclass(frozen=True)
class Ack:
    status: str
    accepted: bool  # False: nothing was changed / queued by this call


STATUS = Attribute("status", str)
APPLICANT = Attribute("applicant", str)
ANIMAL = Attribute("animal", str)
VISIT_NUMBER = Attribute("visit-number", str)
VISIT_RUN_ID = Attribute("visit-run-id", str)
DECISION_NOTE = Attribute("decision-note", str)  # decline reason or counselor note
STOPPED_VISIT_NUMBER = Attribute("stopped-visit-number", str)

WITHDRAWALS = Channel("withdrawals", str)
DECISIONS = Channel("decisions", Decision)
VISIT_REPORTS = Channel("visit-reports", VisitReport)

_LOCKED = StepOptions(execute_lock_attributes=(STATUS.lock(),))


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start (or attach to) the home-visit job for this application."
class StartVisit(Step[ApplicationRequest]):
    def __init__(self, services: Services, visit_flow: HomeVisitFlow) -> None:
        self._services = services
        self._visit_flow = visit_flow

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        client = self._services.client
        visit_number = visit_number_for(input.application_number)
        request = VisitRequest(visit_number, input.application_number, input.applicant,
                               input.animal, report_to=input.application_number)
        try:
            run_id = await client.start_flow(
                self._visit_flow, visit_number, request,
                visit_start_options(request, request_id=f"start-visit:{input.application_number}"))
        except FlowAlreadyStartedError:
            info = await client.describe_flow(visit_number)
            values = await client.get_attributes(visit_number, VISIT_INFO)
            claimed = values.get(VISIT_INFO)
            if claimed is None:
                raise RuntimeError("visit run has no identity yet; retry")  # Step retry
            if claimed.application_number != input.application_number:
                # Someone else's visit under our number: never wait for or stop it.
                return go_to(ApplyVisitResult, VisitWatch(visit_number, "", "conflict"))
            run_id = info.run_id
        VISIT_NUMBER.set(context, visit_number)
        VISIT_RUN_ID.set(context, run_id)
        return go_to(AwaitVisit, VisitWatch(visit_number, run_id))


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait for the visit result, a withdrawal, or a reconcile timer."
class AwaitVisit(Step[VisitWatch]):
    def __init__(self, services: Services) -> None:
        self._services = services

    def wait_for(self, context: Context, input: VisitWatch) -> Wait:
        return Wait.any_of(
            WITHDRAWALS.for_one(),
            VISIT_REPORTS.for_one(),
            Timer.by_duration(RECONCILE_INTERVAL),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitWatch
    ) -> StepDecision:
        reports = [r for r in VISIT_REPORTS.results(context) if r.run_id == input.run_id]
        if reports:
            result = reports[0].result
        elif context.has_timer_fired():
            result = await self._reconcile(input)
        else:
            result = ""  # a withdrawal, or a report of another run
        return go_to(ApplyVisitResult, replace(input, result=result))

    async def _reconcile(self, watch: VisitWatch) -> str:
        """Read the claimed visit run's status; '' while it is still running."""
        client = self._services.client
        try:
            info = await client.describe_flow(watch.visit_number)
        except FlowNotFoundError:
            return "ended"
        if info.run_id == watch.run_id:
            if info.status == FlowStatus.RUNNING:
                return ""
            values = await client.get_attributes(watch.visit_number, VISIT_RESULT_ATTR)
            return values.get(VISIT_RESULT_ATTR) or "ended"
        return "ended"  # a newer run exists, so the claimed one is closed


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Under the status lock, turn the visit result into a status. Withdrawal wins."
class ApplyVisitResult(Step[VisitWatch]):
    def get_step_options(self) -> StepOptions:
        return _LOCKED

    def execute(self, context: Context, input: VisitWatch) -> StepDecision:
        status = STATUS.get(context)
        if status == WITHDRAWN:
            return go_to(StopVisit, None)
        if status != VISIT_PENDING:
            return go_to(AwaitDecision, None) if status == AWAITING_DECISION else dead_end()
        if not input.result:
            return go_to(AwaitVisit, input)  # nothing decided yet; keep waiting
        if input.result == "pass":
            STATUS.set(context, AWAITING_DECISION)
            return go_to(AwaitDecision, None)
        STATUS.set(context, DECLINED)
        DECISION_NOTE.set(context, "home visit failed" if input.result == "fail"
                          else f"home visit {input.result}")
        return graceful_complete(DECLINED)


# dex:group group-id:decision group-label:"Counselor decision"
# dex:explanation text:"Wait for the counselor or a withdrawal; the decision is final only under the status lock."
class AwaitDecision(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(WITHDRAWALS.for_one(), DECISIONS.for_one())

    def get_step_options(self) -> StepOptions:
        return _LOCKED

    def execute(self, context: Context, input: None) -> StepDecision:
        status = STATUS.get(context)
        if status == WITHDRAWN:
            return go_to(StopVisit, None)
        decisions = DECISIONS.results(context)
        if status != AWAITING_DECISION or not decisions:
            return go_to(AwaitDecision, None) if status == AWAITING_DECISION else dead_end()
        decision = decisions[0]
        final = APPROVED if decision.approve else DECLINED
        STATUS.set(context, final)
        DECISION_NOTE.set(context, decision.note)
        return graceful_complete(final)


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Stop the home visit so no visitor is sent, record its number, and close."
class StopVisit(Step[None]):
    def __init__(self, services: Services, visit_flow: HomeVisitFlow) -> None:
        self._services = services
        self._visit_flow = visit_flow

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        claimed = VISIT_RUN_ID.get(context)
        if claimed:  # only a visit this application claimed is ever stopped
            visit_number = visit_number_for(context.flow_id)
            try:
                await self._services.client.invoke_rpc(
                    self._visit_flow.stop_visit, visit_number,
                    options=RPCInvokeOptions(request_id=f"stop-visit:{context.flow_id}"))
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                pass  # the visit job already ended: nothing left to stop
            STOPPED_VISIT_NUMBER.set(context, visit_number)
        return graceful_complete(WITHDRAWN)


class AdoptionApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self, services: Services, visit_flow: HomeVisitFlow) -> None:
        self.start_visit = StartVisit(services, visit_flow)
        self.await_visit = AwaitVisit(services)
        self.apply_visit_result = ApplyVisitResult()
        self.await_decision = AwaitDecision()
        self.stop_visit = StopVisit(services, visit_flow)

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.start_visit).other_steps(
            self.await_visit, self.apply_visit_result, self.await_decision, self.stop_visit)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, APPLICANT, ANIMAL, VISIT_NUMBER, VISIT_RUN_ID, DECISION_NOTE,
            STOPPED_VISIT_NUMBER, WITHDRAWALS, DECISIONS, VISIT_REPORTS)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),), is_transactional=True)
    def withdraw_application(self, context: Context) -> RPCResult[Ack]:
        status = STATUS.get(context)
        if status in FINAL_STATUSES:
            return RPCResult(Ack(status, False))  # decided or already withdrawn: no change
        STATUS.set(context, WITHDRAWN)
        WITHDRAWALS.publish(context, "withdrawn")  # wakes the waiting Step
        return RPCResult(Ack(WITHDRAWN, True))

    @rpc(timeout=timedelta(seconds=10))
    def submit_decision(self, context: Context, decision: Decision) -> RPCResult[Ack]:
        """Counselor decision; queued, and final only once the flow applies it (see module doc)."""
        status = STATUS.get(context)
        if status != AWAITING_DECISION:
            return RPCResult(Ack(status, False))
        DECISIONS.publish(context, decision)
        return RPCResult(Ack(status, True))

    @rpc(timeout=timedelta(seconds=10))
    def record_visit_result(self, context: Context, report: VisitReport) -> RPCResult[Ack]:
        claimed = VISIT_RUN_ID.get(context)
        status = STATUS.get(context)
        if (claimed and claimed != report.run_id) or status != VISIT_PENDING:
            return RPCResult(Ack(status, False))
        VISIT_REPORTS.publish(context, report)
        return RPCResult(Ack(status, True))

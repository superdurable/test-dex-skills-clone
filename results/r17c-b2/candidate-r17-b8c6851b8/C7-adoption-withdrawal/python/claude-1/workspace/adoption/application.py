"""AdoptionApplicationFlow: one adoption application, Flow ID = application number.

Statuses: home_visit -> awaiting_decision -> approved | declined, or withdrawn
from home_visit / awaiting_decision. A failed visit declines.
All status transitions happen under one lock on STATUS (RPCs and ApplyVisit), so a
withdrawal and a visit result / counselor decision are strictly ordered and the
withdrawal wins whenever it commits first.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to, graceful_complete, rpc,
)

from . import visit_service
from .home_visit import (
    VISIT_REQUEST, VISIT_RESULT, HomeVisitFlow, VisitRequest, start_home_visit,
)

HOME_VISIT = "home_visit"
AWAITING_DECISION = "awaiting_decision"
APPROVED = "approved"
DECLINED = "declined"
WITHDRAWN = "withdrawn"
CLOSED_STATUSES = (APPROVED, DECLINED, WITHDRAWN)

CHECK_SECONDS = int(os.environ.get("ADOPTION_POLL_SECONDS", "30"))


@dataclass(frozen=True)
class Application:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class CounselorDecision:
    approve: bool
    counselor: str = ""
    note: str = ""


@dataclass(frozen=True)
class Withdrawal:
    reason: str = ""


@dataclass(frozen=True)
class ActionOutcome:
    accepted: bool
    status: str
    message: str = ""


@dataclass(frozen=True)
class VisitOutcome:
    result: str  # pass | fail | cancelled | timed_out | lost | conflict


STATUS = Attribute("status", str)
APPLICATION = Attribute("application", Application)
VISIT_NUMBER = Attribute("visit-number", str)
VISIT_RUN_ID = Attribute("visit-run-id", str)
VISIT_OUTCOME = Attribute("visit-outcome", str)
STOPPED_VISIT = Attribute("stopped-visit-number", str)
DECISION = Attribute("counselor-decision", CounselorDecision)
WITHDRAW_REASON = Attribute("withdraw-reason", str)
WAKE = Channel("wake", bool)


def visit_number_for(application_number: str) -> str:
    return f"HV-{application_number}"


class StartVisit(Step[Application]):
    def __init__(self, client: AsyncClient, visit_flow: HomeVisitFlow) -> None:
        self.client = client
        self.visit_flow = visit_flow

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Application
    ) -> StepDecision:
        if STATUS.get(context) == WITHDRAWN:
            return go_to(AwaitProgress, None)
        number = visit_number_for(input.application_number)
        request = VisitRequest(number, input.application_number, input.applicant, input.animal)
        try:
            run_id = await start_home_visit(
                self.client, self.visit_flow, request, f"application:{input.application_number}"
            )
        except FlowAlreadyStartedError:
            # Someone else (e.g. a partner shelter) runs this visit number. Claim it only
            # when it was booked for this application.
            info = await self.client.describe_flow(number)
            values = await self.client.get_attributes(number, VISIT_REQUEST, run_id=info.run_id)
            existing = values.get(VISIT_REQUEST)
            if existing is not None and existing.application_number == input.application_number:
                run_id = info.run_id
            else:
                return go_to(ApplyVisit, VisitOutcome("conflict"))
        VISIT_RUN_ID.set(context, run_id)
        return go_to(AwaitProgress, None)


class AwaitProgress(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        status = STATUS.get(context)
        if status == HOME_VISIT:
            return Wait.any_of(WAKE.for_one(), Timer.by_duration(timedelta(seconds=CHECK_SECONDS)))
        if status == AWAITING_DECISION:
            return Wait.until(WAKE.for_one())
        return Wait.skip_immediately()

    def execute(self, context: Context, input: None) -> StepDecision:
        status = STATUS.get(context)
        if status == WITHDRAWN:
            return go_to(CleanupWithdrawal, None)
        if status in (APPROVED, DECLINED):
            return graceful_complete(status)
        if status == HOME_VISIT and context.has_timer_fired():
            return go_to(CheckVisit, None)
        return go_to(AwaitProgress, None)


class CheckVisit(Step[None]):
    """Reads the visit job's status by its run ID (no lock held)."""

    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        number = VISIT_NUMBER.get(context)
        run_id = VISIT_RUN_ID.get(context)
        if not run_id:
            return go_to(AwaitProgress, None)
        try:
            info = await self.client.describe_flow(number, run_id=run_id)
        except FlowNotFoundError:
            return go_to(ApplyVisit, VisitOutcome("lost"))
        if info.status is FlowStatus.RUNNING:
            return go_to(AwaitProgress, None)
        if info.status is not FlowStatus.COMPLETED:
            return go_to(ApplyVisit, VisitOutcome("lost"))
        values = await self.client.get_attributes(number, VISIT_RESULT, run_id=run_id)
        return go_to(ApplyVisit, VisitOutcome(values.get(VISIT_RESULT, "lost")))


class ApplyVisit(Step[VisitOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: VisitOutcome) -> StepDecision:
        if STATUS.get(context) == HOME_VISIT:  # a withdrawal that committed first wins
            VISIT_OUTCOME.set(context, input.result)
            STATUS.set(context, AWAITING_DECISION if input.result == "pass" else DECLINED)
        return go_to(AwaitProgress, None)


class CleanupWithdrawal(Step[None]):
    """Stops the still-going visit so no visitor is sent."""

    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        stopped = STOPPED_VISIT.get(context)
        if stopped:
            run_id = VISIT_RUN_ID.get(context)
            if run_id:
                try:
                    await self.client.stop_flow(stopped, run_id=run_id)
                except (FlowNotActiveOrNotFoundError, FlowClosingError):
                    pass
            # Cancel at the service too: an early cancellation also cancels a booking
            # that is still on its way, and a finished visit stays unchanged.
            await visit_service.cancel_visit(stopped)
        return graceful_complete(WITHDRAWN)


class AdoptionApplicationFlow(Flow[Application]):
    def __init__(self, client: AsyncClient, visit_flow: HomeVisitFlow) -> None:
        self.start_visit = StartVisit(client, visit_flow)
        self.await_progress = AwaitProgress()
        self.check_visit = CheckVisit(client)
        self.apply_visit = ApplyVisit()
        self.cleanup = CleanupWithdrawal(client)

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.start_visit).other_steps(
            self.await_progress, self.check_visit, self.apply_visit, self.cleanup
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, APPLICATION, VISIT_NUMBER, VISIT_RUN_ID, VISIT_OUTCOME, STOPPED_VISIT,
            DECISION, WITHDRAW_REASON, WAKE,
        )

    @rpc(timeout=timedelta(seconds=20), lock_attributes=(STATUS.lock(),))
    def decide(self, context: Context, input: CounselorDecision) -> RPCResult[ActionOutcome]:
        status = STATUS.get(context)
        if status != AWAITING_DECISION:
            return RPCResult(ActionOutcome(False, status, "no passed visit awaiting a decision"))
        new_status = APPROVED if input.approve else DECLINED
        STATUS.set(context, new_status)
        DECISION.set(context, input)
        WAKE.publish(context, True)
        return RPCResult(ActionOutcome(True, new_status))

    @rpc(timeout=timedelta(seconds=20), lock_attributes=(STATUS.lock(),))
    def withdraw(self, context: Context, input: Withdrawal) -> RPCResult[ActionOutcome]:
        status = STATUS.get(context)
        if status in CLOSED_STATUSES:
            return RPCResult(ActionOutcome(False, status, "application is already closed"))
        if status == HOME_VISIT:
            STOPPED_VISIT.set(context, VISIT_NUMBER.get(context))
        STATUS.set(context, WITHDRAWN)
        WITHDRAW_REASON.set(context, input.reason)
        WAKE.publish(context, True)
        return RPCResult(ActionOutcome(True, WITHDRAWN))

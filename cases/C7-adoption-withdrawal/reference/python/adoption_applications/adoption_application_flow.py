"""AdoptionApplicationFlow: home visit as a SubFlow, then the counselor; the applicant may withdraw."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Callable

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    StopFlowOptions,
    StopType,
    SubFlow,
    SubFlowOptions,
    SubFlowReusePolicy,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

from adoption_applications.home_visit_flow import HomeVisitFlow, HomeVisitRequest
from adoption_applications.visit_service import VISIT_PASSED, HomeVisitService

# A home visit that nobody stops ends on its own after 21 days.
HOME_VISIT_TIMEOUT = timedelta(days=21)

WITHDRAWN_PREFIX = "application withdrawn: "

STATUS_VISITING = "visiting"
STATUS_AWAITING_COUNSELOR = "awaiting-counselor"
STATUS_APPROVED = "approved"
STATUS_DECLINED = "declined"
STATUS_WITHDRAWN = "withdrawn"


@dataclass(frozen=True)
class AdoptionApplication:
    application_number: str = field(metadata={"dex_json_name": "applicationNumber"})
    applicant: str
    animal: str


@dataclass(frozen=True)
class CounselorDecision:
    approve: bool
    note: str = ""


@dataclass(frozen=True)
class AdoptionOutcome:
    outcome: str
    note: str


APPLICATION_STATUS = Attribute("applicationStatus", str)
STOPPED_VISIT_FLOW_ID = Attribute("stoppedVisitFlowId", str)
APPLICATION_WITHDRAWN = Channel("applicationWithdrawn", str)
COUNSELOR_DECIDED = Channel("counselorDecided", CounselorDecision)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Record that the application is waiting for its home visit."
class OpenApplication(Step[AdoptionApplication]):
    def execute(self, context: Context, input: AdoptionApplication) -> StepDecision:
        APPLICATION_STATUS.set(context, STATUS_VISITING)
        return go_to(RunHomeVisit, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Run the home visit job, or stop and cancel it when the applicant withdraws first."
class RunHomeVisit(Step[AdoptionApplication]):
    def __init__(
        self,
        client_provider: Callable[[], AsyncClient],
        home_visit_flow: HomeVisitFlow,
        visits: HomeVisitService,
    ) -> None:
        self.client_provider = client_provider
        self.home_visit_flow = home_visit_flow
        self.visits = visits

    def wait_for(self, context: Context, input: AdoptionApplication) -> Wait:
        request = HomeVisitRequest(
            application_number=input.application_number,
            applicant=input.applicant,
            animal=input.animal,
        )
        # The withdrawal comes first: it wins when both are ready.
        return Wait.any_of(
            APPLICATION_WITHDRAWN.for_one(),
            SubFlow.run(
                self.home_visit_flow,
                request,
                SubFlowOptions(
                    timeout=HOME_VISIT_TIMEOUT,
                    reuse_policy=SubFlowReusePolicy.RESTART_IF_PREVIOUS_EXITS_ABNORMALLY,
                ),
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AdoptionApplication
    ) -> StepDecision:
        reasons = APPLICATION_WITHDRAWN.results(context)
        if reasons:
            visit_flow_id = SubFlow.get_flow_id(context)
            await self.stop_home_visit(visit_flow_id)
            # Stopping the visit job alone leaves the booking scheduled, so cancel it as well.
            await asyncio.to_thread(self.visits.cancel_visit, visit_flow_id)
            STOPPED_VISIT_FLOW_ID.set(context, visit_flow_id)
            APPLICATION_STATUS.set(context, STATUS_WITHDRAWN)
            return force_fail(WITHDRAWN_PREFIX + reasons[0])
        visit = SubFlow.get_condition_results(context)
        if visit.status is not FlowStatus.COMPLETED:
            return go_to(
                CloseDeclined, f"home visit ended without a result ({visit.status.value})"
            )
        if visit.single_output(str) != VISIT_PASSED:
            return go_to(CloseDeclined, "home visit failed")
        APPLICATION_STATUS.set(context, STATUS_AWAITING_COUNSELOR)
        return go_to(AwaitCounselorDecision, VISIT_PASSED)

    async def stop_home_visit(self, visit_flow_id: str) -> None:
        """Stops the visit so no visitor is sent; a missing or closed visit counts as stopped."""
        try:
            await self.client_provider().stop_flow(
                visit_flow_id,
                StopFlowOptions(type=StopType.CANCEL, reason="adoption application withdrawn"),
            )
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            return


# dex:group group-id:counselor group-label:"Counselor"
# dex:explanation text:"Wait for the counselor's decision or a withdrawal, whichever comes first."
class AwaitCounselorDecision(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        # The withdrawal comes first: it wins when both are ready.
        return Wait.any_of(APPLICATION_WITHDRAWN.for_one(), COUNSELOR_DECIDED.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        reasons = APPLICATION_WITHDRAWN.results(context)
        if reasons:
            APPLICATION_STATUS.set(context, STATUS_WITHDRAWN)
            return force_fail(WITHDRAWN_PREFIX + reasons[0])
        decision = COUNSELOR_DECIDED.results(context)[0]
        outcome = STATUS_APPROVED if decision.approve else STATUS_DECLINED
        APPLICATION_STATUS.set(context, outcome)
        return graceful_complete(AdoptionOutcome(outcome=outcome, note=decision.note))


# dex:group group-id:decline group-label:"Declined"
# dex:explanation text:"Decline the application because the home visit did not pass."
class CloseDeclined(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        APPLICATION_STATUS.set(context, STATUS_DECLINED)
        return graceful_complete(AdoptionOutcome(outcome=STATUS_DECLINED, note=input))


class AdoptionApplicationFlow(Flow[AdoptionApplication]):
    """One adoption application; withdrawing it also stops the home visit it started."""

    def __init__(
        self,
        client_provider: Callable[[], AsyncClient],
        home_visit_flow: HomeVisitFlow,
        visits: HomeVisitService,
    ) -> None:
        """client_provider returns the Client that stops the visit; it is called only in execute."""
        self.open_application = OpenApplication()
        self.run_home_visit = RunHomeVisit(client_provider, home_visit_flow, visits)
        self.await_counselor_decision = AwaitCounselorDecision()
        self.close_declined = CloseDeclined()

    def get_steps(self) -> StepList[AdoptionApplication]:
        return StepList.start_step(self.open_application).other_steps(
            self.run_home_visit,
            self.await_counselor_decision,
            self.close_declined,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION_STATUS,
            STOPPED_VISIT_FLOW_ID,
            APPLICATION_WITHDRAWN,
            COUNSELOR_DECIDED,
        )

    @rpc
    def withdraw_application(self, context: Context, reason: str) -> None:
        """Withdraws the application; it changes nothing once the counselor has decided."""
        APPLICATION_WITHDRAWN.publish(context, reason)

    @rpc
    def decide_application(self, context: Context, decision: CounselorDecision) -> None:
        """Records the counselor's approval or decline."""
        COUNSELOR_DECIDED.publish(context, decision)

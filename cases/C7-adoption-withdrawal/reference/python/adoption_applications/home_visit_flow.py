"""HomeVisitFlow: one home visit, its own tracked job with its own visit number (Flow ID)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Context,
    Flow,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
)

from adoption_applications.visit_service import (
    VISIT_FAILED,
    VISIT_PASSED,
    VISIT_SCHEDULED,
    HomeVisitService,
)

# A visit takes days to weeks, so a few status lookups a day are enough.
VISIT_STATUS_CHECK_INTERVAL = timedelta(hours=6)
VISIT_STATUS_CHECK_TIMER_ID = "visit-status-check"


@dataclass(frozen=True)
class HomeVisitRequest:
    """The start input of one home visit."""

    application_number: str = field(metadata={"dex_json_name": "applicationNumber"})
    applicant: str
    animal: str


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Book the home visit at the visit service for its visit number, with this run as the reference."
class BookHomeVisit(Step[HomeVisitRequest]):
    def __init__(self, visits: HomeVisitService) -> None:
        self.visits = visits

    def execute(self, context: Context, input: HomeVisitRequest) -> StepDecision:
        # The visit number is the Flow ID; the run ID makes a retried run book a new visit.
        visit_number = context.flow_id
        self.visits.book_visit(visit_number, f"{visit_number}/{context.run_id}", input)
        return go_to(CheckHomeVisitStatus, visit_number)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait for the check interval, then look up the visit status once."
class CheckHomeVisitStatus(Step[str]):
    def __init__(self, visits: HomeVisitService, check_interval: timedelta) -> None:
        self.visits = visits
        self.check_interval = check_interval

    def wait_for(self, context: Context, visit_number: str) -> Wait:
        return Wait.until(
            Timer.by_duration(self.check_interval, condition_id=VISIT_STATUS_CHECK_TIMER_ID)
        )

    def execute(self, context: Context, visit_number: str) -> StepDecision:
        status = self.visits.read_visit_status(visit_number)
        if status in (VISIT_PASSED, VISIT_FAILED):
            return graceful_complete(status)
        if status == VISIT_SCHEDULED:
            return go_to(CheckHomeVisitStatus, visit_number)
        return force_fail(f"home visit {visit_number} ended as {status}")


class HomeVisitFlow(Flow[HomeVisitRequest]):
    """Started by an adoption application as a SubFlow, or directly by a partner shelter."""

    def __init__(
        self,
        visits: HomeVisitService,
        check_interval: timedelta = VISIT_STATUS_CHECK_INTERVAL,
    ) -> None:
        self.book_home_visit = BookHomeVisit(visits)
        self.check_home_visit_status = CheckHomeVisitStatus(visits, check_interval)

    def get_steps(self) -> StepList[HomeVisitRequest]:
        return StepList.start_step(self.book_home_visit).other_steps(self.check_home_visit_status)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of()

import asyncio
from dataclasses import dataclass, field

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    Step, StepDecision, StepList, StopFlowOptions, StopType, Wait,
    force_fail, go_to, graceful_complete, rpc,
)

from .fieldwork_flow import FieldworkRequest, fieldwork_number, start_fieldwork
from .gateway import Gateway
from .models import (
    KIND_FULL, KIND_QUICK, MAX_PANELS, MIN_PANELS, FieldworkEnd, StudyReport,
)

@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: str  # KIND_FULL or KIND_QUICK
    panels: list[str] = field(default_factory=list)


PARALLEL_CALLS = 20

STUDY_PLAN = Attribute("study-plan", StudyRequest)
STUDY_STATUS = Attribute("study-status", str)  # running, closed, rejected
FIELDWORK_RESULTS = Attribute("fieldwork-results", dict[str, FieldworkEnd])
STUDY_REPORT = Attribute("study-report", StudyReport)
FIELDWORK_ENDS = Channel("fieldwork-ends", FieldworkEnd)


@dataclass(frozen=True)
class StudyClosure:
    stopped_fieldwork_numbers: list[str] = field(default_factory=list)


def panels_needed_to_close(plan: StudyRequest) -> int:
    """Full: every panel. Quick: half of the panels, rounded up."""
    total = len(plan.panels)
    return total if plan.kind == KIND_FULL else (total + 1) // 2


def rejection_reason(request: StudyRequest) -> str | None:
    if request.kind not in (KIND_FULL, KIND_QUICK):
        return f"unknown study kind {request.kind!r}"
    if not MIN_PANELS <= len(request.panels) <= MAX_PANELS:
        return f"a study needs {MIN_PANELS} to {MAX_PANELS} panels, got {len(request.panels)}"
    if len(set(request.panels)) != len(request.panels):
        return "panels must be unique"
    return None


async def run_limited(calls):
    """Run many idempotent Client calls, a bounded number at a time."""
    gate = asyncio.Semaphore(PARALLEL_CALLS)

    async def limited(call):
        async with gate:
            return await call()

    return await asyncio.gather(*(limited(call) for call in calls))


# dex:group group-id:start group-label:"Start fieldwork"
# dex:explanation text:"Validate the study and start fieldwork on every panel."
class StartStudyFieldwork(Step[StudyRequest]):
    def __init__(self, gateway: Gateway) -> None:
        self.gateway = gateway

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest
    ) -> StepDecision:
        reason = rejection_reason(input)
        if reason is not None:
            STUDY_STATUS.set(context, "rejected")
            return force_fail(reason)
        STUDY_PLAN.set(context, input)
        STUDY_STATUS.set(context, "running")
        FIELDWORK_RESULTS.set(context, {})
        client = self.gateway.client
        assert client is not None
        # Stable fieldwork numbers and request IDs make a retried start attach, not duplicate.
        await run_limited(
            [
                (lambda panel=panel: start_fieldwork(
                    client,
                    self.gateway.fieldwork_flow,
                    fieldwork_number(input.study_number, panel),
                    FieldworkRequest(panel, input.questionnaire, input.study_number),
                ))
                for panel in input.panels
            ]
        )
        return go_to(AwaitFieldworkEnds, None)


# dex:group group-id:collect group-label:"Collect ended fieldwork"
# dex:explanation text:"Record ended fieldwork and decide whether the study can close."
class AwaitFieldworkEnds(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(FIELDWORK_ENDS.at_least(1))

    def execute(self, context: Context, input: None) -> StepDecision:
        plan = STUDY_PLAN.get(context)
        if plan is None:
            return force_fail("study plan missing")
        results = dict(FIELDWORK_RESULTS.get(context) or {})
        for end in FIELDWORK_ENDS.results(context):
            if end.panel in plan.panels:
                results[end.panel] = end  # the latest report of a panel wins
        FIELDWORK_RESULTS.set(context, results)
        if len(results) < panels_needed_to_close(plan):
            return go_to(AwaitFieldworkEnds, None)
        if plan.kind == KIND_FULL:
            return go_to(CloseStudy, StudyClosure())
        return go_to(StopRemainingFieldwork, None)


# dex:group group-id:close group-label:"Close study"
# dex:explanation text:"Stop every fieldwork still running so it stops paying respondents."
class StopRemainingFieldwork(Step[None]):
    def __init__(self, gateway: Gateway) -> None:
        self.gateway = gateway

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        plan = STUDY_PLAN.get(context)
        results = FIELDWORK_RESULTS.get(context) or {}
        if plan is None:
            return force_fail("study plan missing")
        client = self.gateway.client
        assert client is not None
        running = [
            fieldwork_number(plan.study_number, panel)
            for panel in plan.panels
            if panel not in results
        ]

        async def stop(number: str) -> str | None:
            try:
                await client.stop_flow(
                    number, StopFlowOptions(StopType.CANCEL, reason="study closed")
                )
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                return None  # it ended on its own meanwhile
            return number

        stopped = await run_limited([(lambda n=n: stop(n)) for n in running])
        return go_to(CloseStudy, StudyClosure([n for n in stopped if n is not None]))


# dex:group group-id:close group-label:"Close study"
# dex:explanation text:"Write the study report and close the study."
class CloseStudy(Step[StudyClosure]):
    def execute(self, context: Context, input: StudyClosure) -> StepDecision:
        plan = STUDY_PLAN.get(context)
        results = FIELDWORK_RESULTS.get(context) or {}
        if plan is None:
            return force_fail("study plan missing")
        report = StudyReport(
            study_number=plan.study_number,
            kind=plan.kind,
            ended=[results[panel] for panel in plan.panels if panel in results],
            stopped_fieldwork_numbers=input.stopped_fieldwork_numbers,
        )
        STUDY_REPORT.set(context, report)
        STUDY_STATUS.set(context, "closed")
        return graceful_complete(report)


class StudyFlow(Flow[StudyRequest]):
    """One study. The Flow ID is the study number."""

    def __init__(self, gateway: Gateway) -> None:
        self.start_study_fieldwork = StartStudyFieldwork(gateway)
        self.await_fieldwork_ends = AwaitFieldworkEnds()
        self.stop_remaining_fieldwork = StopRemainingFieldwork(gateway)
        self.close_study = CloseStudy()

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.start_study_fieldwork).other_steps(
            self.await_fieldwork_ends, self.stop_remaining_fieldwork, self.close_study
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STUDY_PLAN, STUDY_STATUS, FIELDWORK_RESULTS, STUDY_REPORT, FIELDWORK_ENDS
        )

    @rpc
    def report_fieldwork_end(self, context: Context, end: FieldworkEnd) -> None:
        """Called by a fieldwork when it ends. Only publishes; the Step records it."""
        FIELDWORK_ENDS.publish(context, end)

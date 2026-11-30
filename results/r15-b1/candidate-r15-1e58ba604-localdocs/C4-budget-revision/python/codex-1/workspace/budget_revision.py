"""Durable Dex flow for one round of regional budget adjustments."""

import asyncio
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256

import httpx
from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow,
    PersistenceSchema, RetryPolicy, Step, StepDecision, StepList, StepMovement,
    StepOptions, Wait, dead_end, force_complete, go_to, go_to_many,
)

MAX_DEPARTMENTS = 254  # Reserve two of Dex's 256 default Worker slots for coordination.
CHECK_SECONDS = 4 * 60 * 60 + 15
COMPUTE_SECONDS = 5 * 60 + 10
QUICK_SECONDS = 15


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float


@dataclass(frozen=True)
class RoundPlan:
    round_id: str
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class DepartmentOutcome:
    department: str
    outcome: str
    stage: str
    started_at: str | None = None
    finished_at: str | None = None
    detail: str | None = None


@dataclass(frozen=True)
class RoundReport:
    round_id: str
    departments: list[DepartmentOutcome]


PLAN = Attribute("round-plan", RoundPlan)
PROGRESS = AttributeMap("department-progress", DepartmentOutcome)
REPORT = Attribute("round-report", RoundReport)
APPROVED = Channel("approved-adjustments", Adjustment)
OUTCOMES = Channel("adjustment-outcomes", DepartmentOutcome)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def department_key(department: str) -> str:
    return sha256(department.encode()).hexdigest()


def step_options(call_seconds: int) -> StepOptions:
    timeout = timedelta(seconds=call_seconds + 15)
    return StepOptions(
        execute_method_timeout=timeout,
        heartbeat_timeout=timeout,
        execute_retry=RetryPolicy(
            maximum_attempts=2,
            total_duration=2 * timeout + timedelta(minutes=1),
        ),
    )


class ServiceError(Exception):
    pass


class Services:
    def __init__(self, client: httpx.AsyncClient | None):
        self.client = client

    async def post(
        self,
        context: AsyncContext,
        path: str,
        body: dict[str, str | float],
        seconds: int,
        expected_field: str,
        expected_value: str,
    ) -> bool:
        if self.client is None:
            raise RuntimeError("Only the worker may call the services")
        key = sha256(f"{context.run_id}:{context.step_execution_id}".encode()).hexdigest()
        async with asyncio.timeout(seconds):
            response = await self.client.post(
                path, json=body, headers={"Idempotency-Key": key}
            )
        try:
            payload = response.json()
        except ValueError as error:
            raise ServiceError(f"Service returned invalid JSON (HTTP {response.status_code})") from error
        if not isinstance(payload, dict):
            raise ServiceError("Service returned an invalid response object")
        if (
            expected_value == "computed"
            and response.status_code == 409
            and payload.get("outcome") == "obsolete"
        ):
            return False
        if response.status_code != 200:
            raise ServiceError(f"HTTP {response.status_code}: {payload.get('error', 'service error')}")
        if payload.get("department") != body["department"]:
            raise ServiceError("Service returned a different department")
        field = payload.get(expected_field)
        if (expected_value and field != expected_value) or not field:
            raise ServiceError(f"Unexpected {expected_field} in service response")
        return True


def record_outcome(context: Context, result: DepartmentOutcome) -> None:
    PROGRESS.set(context, department_key(result.department), result)
    OUTCOMES.publish(context, result)


def failure_detail(context: Context) -> str:
    error = context.recovery_error
    return error.detail if error else "Step failed"


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Start the approval checks in parallel and start the spreadsheet queue consumer."
class StartRound(Step[RoundPlan]):
    def execute(self, context: Context, input: RoundPlan) -> StepDecision:
        PLAN.set(context, input)
        if not input.adjustments:
            report = RoundReport(input.round_id, [])
            REPORT.set(context, report)
            return force_complete(report)
        movements = [StepMovement.of(CheckApproval, item) for item in input.adjustments]
        movements.append(StepMovement.of(TakeApprovedAdjustment, None))
        movements.append(StepMovement.of(FinalizeRound, input))
        return go_to_many(*movements)


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Check a department with its approval service and queue passing adjustments."
class CheckApproval(Step[Adjustment]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return step_options(CHECK_SECONDS).on_execute_failure_proceed_to(RecordApprovalFailure)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        await self.services.post(
            context, "/approvals/checks", asdict(input), CHECK_SECONDS, "result", "passed"
        )
        PROGRESS.set(
            context, department_key(input.department),
            DepartmentOutcome(input.department, "approved", "queued"),
        )
        APPROVED.publish(context, input)
        return dead_end()


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Record a department whose approval attempts failed."
class RecordApprovalFailure(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        record_outcome(context, DepartmentOutcome(
            input.department, "failed", "approval", detail=failure_detail(context)
        ))
        return dead_end()


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Take exactly one approved adjustment and record when application begins."
class TakeApprovedAdjustment(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(APPROVED.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        adjustment = APPROVED.results(context)[0]
        work = DepartmentOutcome(adjustment.department, "applying", "open", now())
        PROGRESS.set(context, department_key(work.department), work)
        return go_to(OpenDraft, OpenRequest(adjustment, work))


@dataclass(frozen=True)
class OpenRequest:
    adjustment: Adjustment
    work: DepartmentOutcome


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Open a draft from the current saved budget."
class OpenDraft(Step[OpenRequest]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return step_options(QUICK_SECONDS).on_execute_failure_proceed_to(RecordOpenFailure)

    async def execute(self, context: AsyncContext, input: OpenRequest) -> StepDecision:
        await self.services.post(
            context, "/spreadsheet/revision-drafts", asdict(input.adjustment),
            QUICK_SECONDS, "draft_number", "",
        )
        work = replace(input.work, stage="compute")
        PROGRESS.set(context, department_key(work.department), work)
        return go_to(ComputeRevision, work)


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Compute the revision and withdraw it if the spreadsheet service reports it obsolete."
class ComputeRevision(Step[DepartmentOutcome]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return step_options(COMPUTE_SECONDS).on_execute_failure_proceed_to(RecordApplyFailure)

    async def execute(self, context: AsyncContext, input: DepartmentOutcome) -> StepDecision:
        computed = await self.services.post(
            context, "/spreadsheet/revision-drafts/compute", {"department": input.department},
            COMPUTE_SECONDS, "status", "computed",
        )
        if not computed:
            record_outcome(context, replace(input, outcome="withdrawn", finished_at=now()))
            return go_to(TakeApprovedAdjustment, None)
        work = replace(input, stage="save")
        PROGRESS.set(context, department_key(work.department), work)
        return go_to(SaveRevision, work)


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Save the already computed draft, then return to the queue."
class SaveRevision(Step[DepartmentOutcome]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return step_options(QUICK_SECONDS).on_execute_failure_proceed_to(RecordApplyFailure)

    async def execute(self, context: AsyncContext, input: DepartmentOutcome) -> StepDecision:
        await self.services.post(
            context, "/spreadsheet/revision-drafts/save", {"department": input.department},
            QUICK_SECONDS, "status", "saved",
        )
        record_outcome(context, replace(input, outcome="saved", finished_at=now()))
        return go_to(TakeApprovedAdjustment, None)


def record_apply_failure(context: Context, work: DepartmentOutcome) -> None:
    record_outcome(context, replace(
        work, outcome="failed", finished_at=now(), detail=failure_detail(context)
    ))


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Record an exhausted open retry and return to the queue."
class RecordOpenFailure(Step[OpenRequest]):
    def execute(self, context: Context, input: OpenRequest) -> StepDecision:
        record_apply_failure(context, input.work)
        return go_to(TakeApprovedAdjustment, None)


# dex:group group-id:spreadsheet group-label:"Spreadsheet revisions"
# dex:explanation text:"Record an exhausted compute or save retry and return to the queue."
class RecordApplyFailure(Step[DepartmentOutcome]):
    def execute(self, context: Context, input: DepartmentOutcome) -> StepDecision:
        record_apply_failure(context, input)
        return go_to(TakeApprovedAdjustment, None)


# dex:group group-id:report group-label:"Round report"
# dex:explanation text:"Wait for every department's terminal outcome and commit the report."
class FinalizeRound(Step[RoundPlan]):
    def wait_for(self, context: Context, input: RoundPlan) -> Wait:
        return Wait.until(OUTCOMES.for_n(len(input.adjustments)))

    def execute(self, context: Context, input: RoundPlan) -> StepDecision:
        results = {item.department: item for item in OUTCOMES.results(context)}
        report = RoundReport(input.round_id, [results[item.department] for item in input.adjustments])
        REPORT.set(context, report)
        # All provider calls have ended. Closing cancels the idle queue consumer.
        return force_complete(report)


class RegionalBudgetRevision(Flow[RoundPlan]):
    def __init__(self, services: Services):
        self.start_round = StartRound()
        self.check_approval = CheckApproval(services)
        self.record_approval_failure = RecordApprovalFailure()
        self.take_approved = TakeApprovedAdjustment()
        self.open_draft = OpenDraft(services)
        self.compute_revision = ComputeRevision(services)
        self.save_revision = SaveRevision(services)
        self.record_open_failure = RecordOpenFailure()
        self.record_apply_failure = RecordApplyFailure()
        self.finalize_round = FinalizeRound()

    def get_steps(self) -> StepList[RoundPlan]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval, self.record_approval_failure, self.take_approved,
            self.open_draft, self.compute_revision, self.save_revision,
            self.record_open_failure, self.record_apply_failure, self.finalize_round,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PLAN, PROGRESS, REPORT, APPROVED, OUTCOMES)

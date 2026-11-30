from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
)

from .services import (
    APPROVAL_TIMEOUT,
    COMPUTE_TIMEOUT,
    DRAFT_TIMEOUT,
    BudgetServices,
    require_result,
)

MAX_DEPARTMENTS = 999  # One extra active Step is reserved for the spreadsheet.


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float


@dataclass(frozen=True)
class RoundInput:
    quarter: str
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class DepartmentStatus:
    department: str
    amount_usd: float
    outcome: str = "pending"
    started_at: str | None = None
    finished_at: str | None = None
    failure_stage: str | None = None


@dataclass(frozen=True)
class RoundReport:
    quarter: str
    departments: dict[str, DepartmentStatus]
    completed_at: str | None = None


@dataclass(frozen=True)
class ApprovalResult:
    adjustment: Adjustment
    passed: bool


REPORT = Attribute("round-report", RoundReport)
APPROVALS = Channel("approval-results", ApprovalResult)


def initial_report(input: RoundInput) -> RoundReport:
    return RoundReport(
        input.quarter,
        {
            item.department: DepartmentStatus(item.department, item.amount_usd)
            for item in input.adjustments
        },
    )


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def update_department(
    context: Context, department: str, **changes: str | None
) -> None:
    report = REPORT.get(context)
    updated = replace(report.departments[department], **changes)
    REPORT.set(context, replace(report, departments=report.departments | {department: updated}))


def provider_options(timeout: timedelta) -> StepOptions:
    method_timeout = timeout + timedelta(seconds=15)
    return StepOptions(
        execute_method_timeout=method_timeout,
        heartbeat_timeout=method_timeout,
        execute_retry=RetryPolicy(
            maximum_attempts=2,
            total_duration=2 * method_timeout + timedelta(minutes=1),
        ),
    )


# dex:group group-id:round group-label:"Revision round"
# dex:explanation text:"Start every approval and start the spreadsheet consumer."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        if REPORT.get(context) is None:
            REPORT.set(context, initial_report(input))
        if not input.adjustments:
            return go_to(CompleteReport, None)
        return go_to_many(
            StepMovement.of(NextApproval, None),
            *(StepMovement.of(CheckApproval, item) for item in input.adjustments),
        )


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Check one department's adjustment and queue its approval result."
class CheckApproval(Step[Adjustment]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(APPROVAL_TIMEOUT).on_execute_failure_proceed_to(ApprovalFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        response = await self.services.post(
            context.run_id, "/approvals/checks", input.department, APPROVAL_TIMEOUT,
            amount_usd=input.amount_usd,
        )
        require_result(response, input.department, "result", "passed")
        APPROVALS.publish(context, ApprovalResult(input, passed=True))
        return dead_end()


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Queue the failed approval after its attempts are exhausted."
class ApprovalFailed(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        APPROVALS.publish(context, ApprovalResult(input, passed=False))
        return dead_end()


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Take one approval result and start the next eligible spreadsheet revision."
class NextApproval(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(APPROVALS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        result = APPROVALS.results(context)[0]
        department = result.adjustment.department
        if result.passed:
            update_department(context, department, outcome="opening", started_at=utc_now())
            return go_to(OpenDraft, result.adjustment)
        update_department(context, department, outcome="failed", failure_stage="approval")
        return go_to(ContinueRound, None)


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Open a draft using the current saved budget."
class OpenDraft(Step[Adjustment]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(DRAFT_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        response = await self.services.post(
            context.run_id, "/spreadsheet/revision-drafts", input.department, DRAFT_TIMEOUT,
            amount_usd=input.amount_usd,
        )
        require_result(response, input.department, "draft_number", str)
        update_department(context, input.department, outcome="computing")
        return go_to(ComputeFigures, input)


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Compute the revised figures and withdraw obsolete adjustments."
class ComputeFigures(Step[Adjustment]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(COMPUTE_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        response = await self.services.post(
            context.run_id, "/spreadsheet/revision-drafts/compute", input.department, COMPUTE_TIMEOUT,
        )
        if response.status_code == 409 and response.json().get("outcome") == "obsolete":
            update_department(context, input.department, outcome="withdrawn", finished_at=utc_now())
            return go_to(ContinueRound, None)
        require_result(response, input.department, "status", "computed")
        update_department(context, input.department, outcome="saving")
        return go_to(SaveSheet, input)


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Save the computed draft as the current budget."
class SaveSheet(Step[Adjustment]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(DRAFT_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        response = await self.services.post(
            context.run_id, "/spreadsheet/revision-drafts/save", input.department, DRAFT_TIMEOUT,
        )
        require_result(response, input.department, "status", "saved")
        update_department(context, input.department, outcome="saved", finished_at=utc_now())
        return go_to(ContinueRound, None)


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Record an exhausted spreadsheet stage and release the consumer."
class ApplicationFailed(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        state = REPORT.get(context).departments[input.department]
        stage = {"opening": "open", "computing": "compute", "saving": "save"}[state.outcome]
        update_department(
            context, input.department, outcome="failed", failure_stage=stage, finished_at=utc_now(),
        )
        return go_to(ContinueRound, None)


# dex:group group-id:apply group-label:"Spreadsheet revisions"
# dex:explanation text:"Resume consuming approval results until every department has a terminal outcome."
class ContinueRound(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        report = REPORT.get(context)
        if all(
            item.outcome in {"saved", "failed", "withdrawn"}
            for item in report.departments.values()
        ):
            return go_to(CompleteReport, None)
        return go_to(NextApproval, None)


# dex:group group-id:round group-label:"Revision round"
# dex:explanation text:"Close the round with the durable finance report."
class CompleteReport(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        report = replace(REPORT.get(context), completed_at=utc_now())
        REPORT.set(context, report)
        return graceful_complete(report)


class BudgetRevisionRound(Flow[RoundInput]):
    def __init__(self, services: BudgetServices) -> None:
        self.start_round = StartRound()
        self.check_approval = CheckApproval(services)
        self.approval_failed = ApprovalFailed()
        self.next_approval = NextApproval()
        self.open_draft = OpenDraft(services)
        self.compute_figures = ComputeFigures(services)
        self.save_sheet = SaveSheet(services)
        self.application_failed = ApplicationFailed()
        self.continue_round = ContinueRound()
        self.complete_report = CompleteReport()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval,
            self.approval_failed,
            self.next_approval,
            self.open_draft,
            self.compute_figures,
            self.save_sheet,
            self.application_failed,
            self.continue_round,
            self.complete_report,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REPORT, APPROVALS)

"""Durable revision round for the shared regional budget."""

import asyncio
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Literal

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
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
    rpc,
)

FLOW_ID = "regional-budget"
TASK_QUEUE = "regional-budget-revisions"
# One of Dex's 1000 active Step executions is the spreadsheet consumer.
MAX_DEPARTMENTS = 999

APPROVAL_TIMEOUT = timedelta(hours=4, seconds=15)
COMPUTE_TIMEOUT = timedelta(minutes=5, seconds=15)
QUICK_TIMEOUT = timedelta(seconds=15)


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float


@dataclass(frozen=True)
class RoundInput:
    quarter: str
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class ApprovalResult:
    adjustment: Adjustment
    error: str | None = None


Stage = Literal["checking_approval", "opening_draft", "computing", "saving"]
Outcome = Literal["saved", "failed", "withdrawn"]


@dataclass(frozen=True)
class DepartmentStatus:
    department: str
    amount_usd: float
    status: Stage | Outcome | Literal["pending"] = "pending"
    application_started_at: str | None = None
    application_finished_at: str | None = None
    failed_stage: Stage | None = None
    error: str | None = None
    sheet_version: int | str | None = None


@dataclass(frozen=True)
class RoundStatus:
    quarter: str
    run_id: str
    departments: dict[str, DepartmentStatus]
    completed_at: str | None = None


ROUND = Attribute("round-status", RoundStatus)
APPROVALS = Channel("approval-results", ApprovalResult)


def utc_now() -> str:
    return datetime.now(UTC).isoformat()


def provider_options(timeout: timedelta) -> StepOptions:
    return StepOptions(
        execute_method_timeout=timeout + timedelta(seconds=15),
        heartbeat_timeout=timeout + timedelta(seconds=15),
        execute_retry=RetryPolicy(
            maximum_attempts=2, total_duration=2 * timeout + timedelta(minutes=1)
        ),
    )


class ServiceError(RuntimeError):
    pass


class BudgetServices:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def post(
        self,
        context: AsyncContext,
        path: str,
        fields: dict[str, str | float],
        timeout: timedelta,
        *,
        obsolete_allowed: bool = False,
    ) -> dict | None:
        seconds = timeout.total_seconds()
        key = f"{context.run_id}/{context.step_execution_id}"
        async with asyncio.timeout(seconds):
            response = await self.http.post(
                path,
                json=fields,
                headers={"Idempotency-Key": key},
                timeout=httpx.Timeout(seconds, connect=10, write=10, pool=10),
            )

        if response.status_code == 503:
            raise ServiceError(f"{path}: service unavailable (HTTP 503)")
        if response.status_code == 409 and obsolete_allowed:
            if response.json().get("outcome") == "obsolete":
                return None
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or result.get("department") != fields["department"]:
            raise ServiceError(f"{path}: unexpected response")
        return result


def failure_detail(context: Context) -> str:
    failure = context.recovery_error
    return failure.detail if failure and failure.detail else "Stage attempts exhausted"


def read_round(context: Context) -> RoundStatus:
    state = ROUND.get(context)
    if state is None:
        raise RuntimeError("Revision round state was not initialized")
    return state


def update_department(
    context: Context, adjustment: Adjustment, **changes
) -> RoundStatus:
    state = read_round(context)
    departments = state.departments.copy()
    departments[adjustment.department] = replace(departments[adjustment.department], **changes)
    state = replace(state, departments=departments)
    ROUND.set(context, state)
    return state


# dex:group group-id:start group-label:"Start round"
# dex:explanation text:"Initialize the report and start the department checks in parallel."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        ROUND.set(
            context,
            RoundStatus(
                input.quarter,
                context.run_id,
                {
                    item.department: DepartmentStatus(item.department, item.amount_usd)
                    for item in input.adjustments
                },
            ),
        )
        return go_to_many(
            StepMovement.of(AwaitApprovalResult, len(input.adjustments)),
            *(StepMovement.of(CheckApproval, item) for item in input.adjustments),
        )


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Check one department's adjustment and queue it on approval."
class CheckApproval(Step[Adjustment]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(APPROVAL_TIMEOUT).on_execute_failure_proceed_to(ApprovalFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:
        result = await self.services.post(
            context, "/approvals/checks", asdict(input), APPROVAL_TIMEOUT
        )
        if result is None or result.get("result") != "passed":
            raise ServiceError("Approval service did not report a passed check")
        APPROVALS.publish(context, ApprovalResult(input))
        return dead_end()


# dex:group group-id:approval group-label:"Department approvals"
# dex:explanation text:"Send an exhausted approval check to the report as a failure."
class ApprovalFailed(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        APPROVALS.publish(context, ApprovalResult(input, failure_detail(context)))
        return dead_end()


# dex:group group-id:queue group-label:"Select next adjustment"
# dex:explanation text:"Take one completed approval result when the spreadsheet is free."
class AwaitApprovalResult(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        if input == 0:
            return Wait.skip_immediately()
        return Wait.until(APPROVALS.for_one())

    def execute(self, context: Context, input: int) -> StepDecision:
        if input == 0:
            report = replace(read_round(context), completed_at=utc_now())
            ROUND.set(context, report)
            return graceful_complete(report)

        result = APPROVALS.results(context)[0]
        if result.error is not None:
            update_department(
                context, result.adjustment, status="failed",
                failed_stage="checking_approval", error=result.error,
            )
            return go_to(AwaitApprovalResult, input - 1)

        update_department(
            context, result.adjustment, status="opening_draft", application_started_at=utc_now()
        )
        return go_to(OpenDraft, Application(result.adjustment, input - 1))


@dataclass(frozen=True)
class Application:
    adjustment: Adjustment
    remaining: int


# dex:group group-id:spreadsheet group-label:"Apply adjustment"
# dex:explanation text:"Open a draft of the latest saved budget for this adjustment."
class OpenDraft(Step[Application]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(QUICK_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        result = await self.services.post(
            context, "/spreadsheet/revision-drafts", asdict(input.adjustment), QUICK_TIMEOUT
        )
        if result is None or not isinstance(result.get("draft_number"), str):
            raise ServiceError("Spreadsheet service did not return a draft number")
        update_department(context, input.adjustment, status="computing")
        return go_to(ComputeFigures, input)


# dex:group group-id:spreadsheet group-label:"Apply adjustment"
# dex:explanation text:"Compute the revised figures or record the adjustment as withdrawn."
class ComputeFigures(Step[Application]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(COMPUTE_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        result = await self.services.post(
            context,
            "/spreadsheet/revision-drafts/compute",
            {"department": input.adjustment.department},
            COMPUTE_TIMEOUT,
            obsolete_allowed=True,
        )
        if result is None:
            update_department(
                context, input.adjustment, status="withdrawn", application_finished_at=utc_now()
            )
            return go_to(AwaitApprovalResult, input.remaining)
        if result.get("status") != "computed":
            raise ServiceError("Spreadsheet service did not confirm computation")
        update_department(context, input.adjustment, status="saving")
        return go_to(SaveSheet, input)


# dex:group group-id:spreadsheet group-label:"Apply adjustment"
# dex:explanation text:"Save the computed draft and record the sheet version and finish time."
class SaveSheet(Step[Application]):
    def __init__(self, services: BudgetServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return provider_options(QUICK_TIMEOUT).on_execute_failure_proceed_to(ApplicationFailed)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        result = await self.services.post(
            context,
            "/spreadsheet/revision-drafts/save",
            {"department": input.adjustment.department},
            QUICK_TIMEOUT,
        )
        if result is None or result.get("status") != "saved":
            raise ServiceError("Spreadsheet service did not confirm the save")
        version = result.get("sheet_version")
        update_department(
            context, input.adjustment, status="saved",
            application_finished_at=utc_now(),
            sheet_version=version if type(version) in (int, str) else None,
        )
        return go_to(AwaitApprovalResult, input.remaining)


# dex:group group-id:spreadsheet group-label:"Apply adjustment"
# dex:explanation text:"Record the failed stage and free the spreadsheet for the next adjustment."
class ApplicationFailed(Step[Application]):
    def execute(self, context: Context, input: Application) -> StepDecision:
        failed_stage = read_round(context).departments[input.adjustment.department].status
        update_department(
            context, input.adjustment, status="failed", failed_stage=failed_stage,
            application_finished_at=utc_now(), error=failure_detail(context),
        )
        return go_to(AwaitApprovalResult, input.remaining)


class BudgetRevisionRound(Flow[RoundInput]):
    def __init__(self, services: BudgetServices) -> None:
        self.start_round = StartRound()
        self.check_approval = CheckApproval(services)
        self.approval_failed = ApprovalFailed()
        self.await_approval = AwaitApprovalResult()
        self.open_draft = OpenDraft(services)
        self.compute_figures = ComputeFigures(services)
        self.save_sheet = SaveSheet(services)
        self.application_failed = ApplicationFailed()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval,
            self.approval_failed,
            self.await_approval,
            self.open_draft,
            self.compute_figures,
            self.save_sheet,
            self.application_failed,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ROUND, APPROVALS)

    @rpc
    def get_round_status(self, context: Context) -> RPCResult[RoundStatus | None]:
        return RPCResult(ROUND.get(context))

import asyncio
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from typing import Callable

from dex import (AsyncContext, Attribute, Channel, Context, Flow, Join, JoinRound, PersistenceSchema,
                 RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Wait, go_to, go_to_many, graceful_complete)


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount: int
    fail_open: bool = False
    obsolete: bool = False
    fail_save: bool = False


@dataclass(frozen=True)
class RoundInput:
    initial_balance: int
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class Outcome:
    department: str
    status: str
    started_at: str | None
    finished_at: str | None
    detail: str = ""


@dataclass(frozen=True)
class Work:
    adjustment: Adjustment
    round: JoinRound
    started_at: str | None = None
    base: int = 0
    revised: int = 0
    stage: str = "approval"


@dataclass(frozen=True)
class Report:
    outcomes: list[Outcome]
    final_balance: int


BALANCE = Attribute("balance", int)
REPORT = Attribute("report", Report)
TOKEN = Channel("spreadsheet-token", str)
COMPLETED = Join("adjustments-completed", Outcome)


def timestamp() -> str:
    # Observational timestamps only; never used to route or establish identity.
    return datetime.now(timezone.utc).isoformat()


def check_approval(adjustment: Adjustment) -> bool:
    return True


def open_draft(adjustment: Adjustment, balance: int) -> int:
    if adjustment.fail_open:
        raise RuntimeError("fake draft open failure")
    return balance


def compute_revision(adjustment: Adjustment, base: int) -> int | None:
    return None if adjustment.obsolete else base + adjustment.amount


def save_sheet(adjustment: Adjustment, revised: int) -> int:
    if adjustment.fail_save:
        raise RuntimeError("fake save failure")
    return revised



def builder(adjustment: Adjustment) -> Callable[[JoinRound], StepMovement[Work]]:
    return lambda round: StepMovement.of(CheckDepartment, Work(adjustment, round))


# dex:group group-id:setup group-label:"Round setup"
# dex:explanation text:"Start all department checks and initialize the shared budget."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        BALANCE.set(context, input.initial_balance)
        if not input.adjustments:
            report = Report([], input.initial_balance)
            REPORT.set(context, report)
            return graceful_complete(report)
        TOKEN.publish(context, "token")
        return go_to_many(*COMPLETED.fork(context, [builder(a) for a in input.adjustments],
            lambda round: StepMovement.of(FinishRound, round)))


# dex:group group-id:approval group-label:"Department checks"
# dex:explanation text:"Check one department independently of the other departments."
class CheckDepartment(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=4), heartbeat_timeout=timedelta(hours=4), execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(hours=9))).on_execute_failure_proceed_to(ApprovalFailed)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        if not await asyncio.to_thread(check_approval, input.adjustment):
            return COMPLETED.end_branch(context, input.round, Outcome(
                input.adjustment.department, "failed", None, None, "approval rejected"))
        return go_to(EnterRevision, input)


# dex:group group-id:approval group-label:"Department checks"
# dex:explanation text:"Record an exhausted department check without blocking the round."
class ApprovalFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return COMPLETED.end_branch(context, input.round, Outcome(
            input.adjustment.department, "failed", None, None, "approval check failed"))


# dex:group group-id:revision group-label:"Exclusive revision"
# dex:explanation text:"Acquire the single spreadsheet token before starting an adjustment."
class EnterRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=1), heartbeat_timeout=timedelta(minutes=1), execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(minutes=3))).on_execute_failure_proceed_to(RevisionFailed)

    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(TOKEN.for_one())

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(OpenDraft, replace(input, started_at=timestamp(), stage="open"))


# dex:group group-id:revision group-label:"Exclusive revision"
# dex:explanation text:"Open a draft from the latest saved budget."
class OpenDraft(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=1), heartbeat_timeout=timedelta(minutes=1), execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(minutes=3))).on_execute_failure_proceed_to(RevisionFailed)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        base = await asyncio.to_thread(open_draft, input.adjustment, BALANCE.get(context) or 0)
        return go_to(ComputeFigures, replace(input, base=base, stage="compute"))


# dex:group group-id:revision group-label:"Exclusive revision"
# dex:explanation text:"Compute from the opened draft or withdraw an obsolete adjustment."
class ComputeFigures(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=15), heartbeat_timeout=timedelta(minutes=15), execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(minutes=31))).on_execute_failure_proceed_to(RevisionFailed)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        revised = await asyncio.to_thread(compute_revision, input.adjustment, input.base)
        if revised is None:
            TOKEN.publish(context, "token")
            return COMPLETED.end_branch(context, input.round, Outcome(
                input.adjustment.department, "withdrawn", input.started_at, timestamp()))
        return go_to(SaveRevision, replace(input, revised=revised, stage="save"))


# dex:group group-id:revision group-label:"Exclusive revision"
# dex:explanation text:"Save the computed revision and release the spreadsheet."
class SaveRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=1), heartbeat_timeout=timedelta(minutes=1), execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(minutes=3))).on_execute_failure_proceed_to(RevisionFailed)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        saved = await asyncio.to_thread(save_sheet, input.adjustment, input.revised)
        BALANCE.set(context, saved)
        TOKEN.publish(context, "token")
        return COMPLETED.end_branch(context, input.round, Outcome(
            input.adjustment.department, "saved", input.started_at, timestamp()))


# dex:group group-id:revision group-label:"Exclusive revision"
# dex:explanation text:"Record an exhausted revision stage and release the spreadsheet."
class RevisionFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, "token")
        return COMPLETED.end_branch(context, input.round, Outcome(
            input.adjustment.department, "failed", input.started_at, timestamp(),
            f"{input.stage} failed after two attempts"))


# dex:group group-id:report group-label:"Round report"
# dex:explanation text:"Wait for all outcomes and retain the final report."
class FinishRound(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(COMPLETED.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        report = Report(sorted(COMPLETED.branch_results(context, input), key=lambda o: o.department),
                        BALANCE.get(context) or 0)
        REPORT.set(context, report)
        return graceful_complete(report)


class BudgetRevisionRound(Flow[RoundInput]):
    def __init__(self) -> None:
        self.start = StartRound()
        self.check = CheckDepartment()
        self.approval_failed = ApprovalFailed()
        self.enter = EnterRevision()
        self.open = OpenDraft()
        self.compute = ComputeFigures()
        self.save = SaveRevision()
        self.failed = RevisionFailed()
        self.finish = FinishRound()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start).other_steps(self.check, self.approval_failed,
            self.enter, self.open, self.compute, self.save, self.failed, self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BALANCE, REPORT, TOKEN, COMPLETED)

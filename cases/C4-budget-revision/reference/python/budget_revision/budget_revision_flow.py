"""BudgetRevisionFlow: check every adjustment at once, then apply them one at a time."""

from __future__ import annotations

import time
from dataclasses import dataclass, field, replace
from datetime import timedelta
from typing import Any

from dex import (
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

from budget_revision.spreadsheet_service import (
    ApprovalServiceClient,
    BudgetAdjustment,
    SpreadsheetServiceClient,
)


@dataclass(frozen=True)
class RevisionRound:
    round_id: str = field(metadata={"dex_json_name": "roundId"})
    adjustments: list[BudgetAdjustment] = field(default_factory=list)


@dataclass(frozen=True)
class AdjustmentTurn:
    adjustment: BudgetAdjustment
    started_at_millis: int = field(default=0, metadata={"dex_json_name": "startedAtMillis"})


@dataclass(frozen=True)
class AdjustmentRecord:
    department: str
    outcome: str
    started_at_millis: int = field(metadata={"dex_json_name": "startedAtMillis"})
    finished_at_millis: int = field(metadata={"dex_json_name": "finishedAtMillis"})


@dataclass(frozen=True)
class RevisionReport:
    adjustments: list[AdjustmentRecord] = field(default_factory=list)


# One message in this Channel is the turn: only its holder may open, compute, and save.
BUDGET_TOKEN = Channel("budgetToken", str)
ADJUSTMENT_FINISHED = Channel("adjustmentFinished", AdjustmentRecord)
STAGE_RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=2)


def section_step_options() -> StepOptions:
    return StepOptions(execute_retry=STAGE_RETRY).on_execute_failure_proceed_to(
        ReleaseBudgetToken
    )


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Publish the single turn and start one check per department plus the report."
class StartRevisionRound(Step[RevisionRound]):
    def execute(self, context: Context, input: RevisionRound) -> StepDecision:
        BUDGET_TOKEN.publish(context, "budget")
        movements: list[StepMovement[Any]] = [
            StepMovement.of(CheckAdjustment, adjustment) for adjustment in input.adjustments
        ]
        movements.append(StepMovement.of(FinishRevisionRound, len(input.adjustments)))
        return go_to_many(*movements)


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Have the department's approval service check its adjustment."
class CheckAdjustment(Step[BudgetAdjustment]):
    def __init__(self, approvals: ApprovalServiceClient) -> None:
        self.approvals = approvals

    def get_step_options(self) -> StepOptions:
        # A check can take hours, so one attempt may run that long.
        return StepOptions(
            execute_retry=STAGE_RETRY,
            execute_method_timeout=timedelta(hours=5),
            heartbeat_timeout=timedelta(hours=5),
        ).on_execute_failure_proceed_to(RecordFailedCheck)

    def execute(self, context: Context, input: BudgetAdjustment) -> StepDecision:
        self.approvals.check_adjustment(input)
        return go_to(EnterBudgetRevision, AdjustmentTurn(adjustment=input))


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Record an adjustment whose check failed; it never held the turn."
class RecordFailedCheck(Step[BudgetAdjustment]):
    def execute(self, context: Context, input: BudgetAdjustment) -> StepDecision:
        now = current_time_millis()
        ADJUSTMENT_FINISHED.publish(
            context,
            AdjustmentRecord(
                department=input.department,
                outcome="failed",
                started_at_millis=now,
                finished_at_millis=now,
            ),
        )
        return dead_end()


# dex:group group-id:section group-label:"One at a time"
# dex:explanation text:"Wait for the turn; this handoff does no protected work."
class EnterBudgetRevision(Step[AdjustmentTurn]):
    def get_step_options(self) -> StepOptions:
        return section_step_options()

    def wait_for(self, context: Context, input: AdjustmentTurn) -> Wait:
        return Wait.until(BUDGET_TOKEN.for_one())

    def execute(self, context: Context, input: AdjustmentTurn) -> StepDecision:
        return go_to(OpenRevisionDraft, input)


# dex:group group-id:section group-label:"One at a time"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenRevisionDraft(Step[AdjustmentTurn]):
    def __init__(self, sheets: SpreadsheetServiceClient) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        return section_step_options()

    def execute(self, context: Context, input: AdjustmentTurn) -> StepDecision:
        started_at_millis = input.started_at_millis or current_time_millis()
        self.sheets.open_revision_draft(input.adjustment)
        return go_to(ComputeRevisedFigures, replace(input, started_at_millis=started_at_millis))


# dex:group group-id:section group-label:"One at a time"
# dex:explanation text:"Compute the revised figures, or withdraw an obsolete adjustment and hand the turn on."
class ComputeRevisedFigures(Step[AdjustmentTurn]):
    def __init__(self, sheets: SpreadsheetServiceClient) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        # Computing can take minutes, so one attempt may run that long.
        return StepOptions(
            execute_retry=STAGE_RETRY,
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
        ).on_execute_failure_proceed_to(ReleaseBudgetToken)

    def execute(self, context: Context, input: AdjustmentTurn) -> StepDecision:
        computed = self.sheets.compute_revised_figures(input.adjustment)
        if not computed:
            leave_budget_revision(context, input, "withdrawn")
            return dead_end()
        return go_to(SaveRevisedSheet, input)


# dex:group group-id:section group-label:"One at a time"
# dex:explanation text:"Save the revised sheet and hand the turn on."
class SaveRevisedSheet(Step[AdjustmentTurn]):
    def __init__(self, sheets: SpreadsheetServiceClient) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        return section_step_options()

    def execute(self, context: Context, input: AdjustmentTurn) -> StepDecision:
        self.sheets.save_revised_sheet(input.adjustment)
        leave_budget_revision(context, input, "saved")
        return dead_end()


# dex:group group-id:section group-label:"One at a time"
# dex:explanation text:"Record a failed adjustment and hand the turn on."
class ReleaseBudgetToken(Step[AdjustmentTurn]):
    def execute(self, context: Context, input: AdjustmentTurn) -> StepDecision:
        leave_budget_revision(context, input, "failed")
        return dead_end()


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Wait for every adjustment's outcome and finish the round with the report."
class FinishRevisionRound(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(ADJUSTMENT_FINISHED.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        return graceful_complete(
            RevisionReport(adjustments=list(ADJUSTMENT_FINISHED.results(context)))
        )


def leave_budget_revision(context: Context, turn: AdjustmentTurn, outcome: str) -> None:
    """Records the outcome and publishes the turn back, in the same Execute."""
    finished_at_millis = current_time_millis()
    ADJUSTMENT_FINISHED.publish(
        context,
        AdjustmentRecord(
            department=turn.adjustment.department,
            outcome=outcome,
            started_at_millis=turn.started_at_millis or finished_at_millis,
            finished_at_millis=finished_at_millis,
        ),
    )
    BUDGET_TOKEN.publish(context, "budget")


def current_time_millis() -> int:
    return time.time_ns() // 1_000_000


class BudgetRevisionFlow(Flow[RevisionRound]):
    def __init__(self, approvals: ApprovalServiceClient, sheets: SpreadsheetServiceClient) -> None:
        self.start_revision_round = StartRevisionRound()
        self.check_adjustment = CheckAdjustment(approvals)
        self.record_failed_check = RecordFailedCheck()
        self.enter_budget_revision = EnterBudgetRevision()
        self.open_revision_draft = OpenRevisionDraft(sheets)
        self.compute_revised_figures = ComputeRevisedFigures(sheets)
        self.save_revised_sheet = SaveRevisedSheet(sheets)
        self.release_budget_token = ReleaseBudgetToken()
        self.finish_revision_round = FinishRevisionRound()

    def get_steps(self) -> StepList[RevisionRound]:
        return StepList.start_step(self.start_revision_round).other_steps(
            self.check_adjustment,
            self.record_failed_check,
            self.enter_budget_revision,
            self.open_revision_draft,
            self.compute_revised_figures,
            self.save_revised_sheet,
            self.release_budget_token,
            self.finish_revision_round,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BUDGET_TOKEN, ADJUSTMENT_FINISHED)

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
                 Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
                 dead_end, go_to, go_to_many, graceful_complete)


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
class Work:
    adjustment: Adjustment
    started: str
    draft_balance: int = 0
    revised_balance: int = 0

@dataclass(frozen=True)
class Outcome:
    department: str
    status: str
    started: str
    finished: str
    detail: str = ""

@dataclass(frozen=True)
class Report:
    outcomes: list[Outcome]
    balance: int

BALANCE = Attribute("balance", int)
TOTAL = Attribute("total", int)
OUTCOMES = Attribute("outcomes", list[Outcome])
REPORT = Attribute("report", Report)
READY = Channel("approved-adjustments", Adjustment)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()

# These pure functions stand in for the external services.
def approve(adjustment: Adjustment) -> bool:
    return True

def open_draft(adjustment: Adjustment, balance: int) -> int:
    if adjustment.fail_open:
        raise RuntimeError("draft open failed")
    return balance

def compute(adjustment: Adjustment, draft: int) -> int | None:
    if adjustment.obsolete:
        return None
    return draft + adjustment.amount

def save(adjustment: Adjustment, revised: int) -> int:
    if adjustment.fail_save:
        raise RuntimeError("sheet save failed")
    return revised


def options(recovery: type[Step[Work]], minutes: int = 1) -> StepOptions:
    return StepOptions(execute_method_timeout=timedelta(minutes=minutes),
                       execute_retry=RetryPolicy(maximum_attempts=2, initial_interval=timedelta(seconds=1))
                       ).on_execute_failure_proceed_to(recovery)


def finish(context: Context, work: Work, status: str, detail: str = "") -> StepDecision:
    outcomes = OUTCOMES.get(context) or []
    outcomes = [*outcomes, Outcome(work.adjustment.department, status, work.started, now(), detail)]
    OUTCOMES.set(context, outcomes)
    if len(outcomes) == TOTAL.get(context):
        report = Report(outcomes, BALANCE.get(context))
        REPORT.set(context, report)
        return graceful_complete(report)
    return go_to(TakeApproved, None)

# dex:group group-id:round group-label:"Revision round"
# dex:explanation text:"Start all department checks and one spreadsheet queue consumer."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        BALANCE.set(context, input.initial_balance)
        TOTAL.set(context, len(input.adjustments))
        OUTCOMES.set(context, [])
        if not input.adjustments:
            report = Report([], input.initial_balance)
            REPORT.set(context, report)
            return graceful_complete(report)
        movements = [StepMovement.of(CheckApproval, a) for a in input.adjustments]
        return go_to_many(*movements, StepMovement.of(TakeApproved, None))

# dex:group group-id:approval group-label:"Department checks"
# dex:explanation text:"Check each department independently and queue approved work."
class CheckApproval(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=12))
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        if approve(input):
            READY.publish(context, input)
        return dead_end()

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Take one approved adjustment; no other consumer runs until it finishes."
class TakeApproved(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READY.for_one())
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(OpenDraft, Work(READY.results(context)[0], now()))

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Open a draft with its own retry boundary."
class OpenDraft(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return options(OpenFailed)
    def execute(self, context: Context, input: Work) -> StepDecision:
        draft = open_draft(input.adjustment, BALANCE.get(context))
        return go_to(ComputeRevision, Work(input.adjustment, input.started, draft))

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Compute the revision or withdraw an obsolete adjustment."
class ComputeRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return options(ComputeFailed, 30)
    def execute(self, context: Context, input: Work) -> StepDecision:
        revised = compute(input.adjustment, input.draft_balance)
        if revised is None:
            return finish(context, input, "withdrawn", "obsolete")
        return go_to(SaveRevision, Work(input.adjustment, input.started, input.draft_balance, revised))

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Save the computed revision with its own retry boundary."
class SaveRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return options(SaveFailed)
    def execute(self, context: Context, input: Work) -> StepDecision:
        BALANCE.set(context, save(input.adjustment, input.revised_balance))
        return finish(context, input, "saved")

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Record an exhausted draft-open failure."
class OpenFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return finish(context, input, "failed", "open failed after two attempts")

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Record an exhausted computation failure."
class ComputeFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return finish(context, input, "failed", "compute failed after two attempts")

# dex:group group-id:spreadsheet group-label:"Apply adjustments"
# dex:explanation text:"Record an exhausted save failure."
class SaveFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return finish(context, input, "failed", "save failed after two attempts")

class BudgetRevisionRound(Flow[RoundInput]):
    def __init__(self) -> None:
        self.start = StartRound()
        self.steps = (CheckApproval(), TakeApproved(), OpenDraft(), ComputeRevision(),
                      SaveRevision(), OpenFailed(), ComputeFailed(), SaveFailed())
    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start).other_steps(*self.steps)
    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BALANCE, TOTAL, OUTCOMES, REPORT, READY)

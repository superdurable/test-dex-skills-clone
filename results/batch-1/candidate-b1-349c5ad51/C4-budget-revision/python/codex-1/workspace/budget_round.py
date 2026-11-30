from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Optional

from dex import (Attribute, Channel, Context, Flow, Join, JoinRound, PersistenceSchema,
                 RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Wait, go_to, go_to_many, graceful_complete)


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_cents: int
    fail_open: bool = False
    obsolete: bool = False
    fail_save: bool = False


@dataclass(frozen=True)
class RoundInput:
    initial_balance_cents: int
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class Work:
    adjustment: Adjustment
    round: JoinRound
    started_at: Optional[str] = None
    draft_balance: int = 0
    revised_balance: int = 0


@dataclass(frozen=True)
class Outcome:
    department: str
    status: str
    started_at: Optional[str]
    finished_at: str
    failed_stage: Optional[str] = None


@dataclass(frozen=True)
class Report:
    final_balance_cents: int
    outcomes: list[Outcome]


BALANCE = Attribute('balance', int)
REPORT = Attribute('report', Report)
TOKEN = Channel('spreadsheet-token', str)
DONE = Join('department-results', Outcome)


def approve(adjustment: Adjustment) -> bool:
    return True


def open_draft(adjustment: Adjustment, balance: int) -> int:
    if adjustment.fail_open:
        raise RuntimeError('fake open failure')
    return balance


def compute(adjustment: Adjustment, balance: int) -> Optional[int]:
    if adjustment.obsolete:
        return None
    return balance + adjustment.amount_cents


def save(adjustment: Adjustment, revised_balance: int) -> None:
    if adjustment.fail_save:
        raise RuntimeError('fake save failure')



def branch(adjustment: Adjustment):
    return lambda round: StepMovement.of(CheckApproval, Work(adjustment, round))


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start the round and launch all department checks."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        names = [a.department for a in input.adjustments]
        if any(not n.strip() for n in names) or len(names) != len(set(names)):
            raise ValueError('department names must be nonempty and unique')
        BALANCE.set(context, input.initial_balance_cents)
        TOKEN.publish(context, 'token')
        return go_to_many(*DONE.fork(context, [branch(a) for a in input.adjustments],
                                      lambda round: StepMovement.of(CollectReport, round)))


# dex:group group-id:approval group-label:"Approvals"
# dex:explanation text:"Check one department adjustment independently."
class CheckApproval(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=240), execute_retry=RetryPolicy(maximum_attempts=2)).on_execute_failure_proceed_to(ApprovalFailed)

    def execute(self, context: Context, input: Work) -> StepDecision:
        if not approve(input.adjustment):
            return go_to(ApprovalFailed, input)
        return go_to(AcquireToken, input)


# dex:group group-id:approval group-label:"Approvals"
# dex:explanation text:"Record an approval check failure."
class ApprovalFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'failed', None,
                               context.first_attempt_at.isoformat(), 'approval'))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Wait for exclusive access and hand it to the draft stage."
class AcquireToken(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(TOKEN.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2), execute_retry=RetryPolicy(maximum_attempts=2)).on_execute_failure_proceed_to(ReleaseFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(OpenDraft, replace(input, started_at=context.first_attempt_at.isoformat()))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Open a draft from the latest saved balance."
class OpenDraft(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2), execute_retry=RetryPolicy(maximum_attempts=2)).on_execute_failure_proceed_to(OpenFailed)

    def execute(self, context: Context, input: Work) -> StepDecision:
        draft = open_draft(input.adjustment, BALANCE.get(context))
        return go_to(ComputeRevision, replace(input, draft_balance=draft))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Compute the revision or withdraw an obsolete adjustment."
class ComputeRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30), execute_retry=RetryPolicy(maximum_attempts=2)).on_execute_failure_proceed_to(ComputeFailed)

    def execute(self, context: Context, input: Work) -> StepDecision:
        revised = compute(input.adjustment, input.draft_balance)
        if revised is None:
            return go_to(WithdrawRevision, input)
        return go_to(SaveRevision, replace(input, revised_balance=revised))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Save the computed revision without recomputing on retry."
class SaveRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2), execute_retry=RetryPolicy(maximum_attempts=2)).on_execute_failure_proceed_to(SaveFailed)

    def execute(self, context: Context, input: Work) -> StepDecision:
        save(input.adjustment, input.revised_balance)
        BALANCE.set(context, input.revised_balance)
        return go_to(RecordSaved, input)


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Record the saved adjustment and release the spreadsheet."
class RecordSaved(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'saved', input.started_at, context.first_attempt_at.isoformat(), None))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Record the withdrawn adjustment and release the spreadsheet."
class WithdrawRevision(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'withdrawn', input.started_at, context.first_attempt_at.isoformat(), None))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Record an exhausted draft failure and release the spreadsheet."
class OpenFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'failed', input.started_at, context.first_attempt_at.isoformat(), 'open'))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Record an exhausted computation failure and release the spreadsheet."
class ComputeFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'failed', input.started_at, context.first_attempt_at.isoformat(), 'compute'))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Record an exhausted save failure and release the spreadsheet."
class SaveFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'failed', input.started_at, context.first_attempt_at.isoformat(), 'save'))


# dex:group group-id:revision group-label:"Revision"
# dex:explanation text:"Release the token after a handoff failure."
class ReleaseFailure(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        TOKEN.publish(context, 'token')
        return DONE.end_branch(context, input.round, Outcome(input.adjustment.department, 'failed', input.started_at, context.first_attempt_at.isoformat(), 'handoff'))


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Collect every department outcome and retain the final report."
class CollectReport(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(DONE.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        report = Report(BALANCE.get(context), list(DONE.branch_results(context, input)))
        REPORT.set(context, report)
        return graceful_complete(report)


class BudgetRound(Flow[RoundInput]):
    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(StartRound()).other_steps(CheckApproval(), ApprovalFailed(), AcquireToken(),
            OpenDraft(), ComputeRevision(), SaveRevision(), RecordSaved(), WithdrawRevision(), OpenFailed(),
            ComputeFailed(), SaveFailed(), ReleaseFailure(), CollectReport())

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BALANCE, REPORT, TOKEN, DONE)

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, Channel, Context, Flow, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    go_to, go_to_many, graceful_complete,
)

from . import fakes

SAVED = "SAVED"
FAILED = "FAILED"
WITHDRAWN = "WITHDRAWN"


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_cents: int
    # Test flags for the fake spreadsheet / approval services.
    fail_open_draft: bool = False
    obsolete: bool = False
    fail_save: bool = False
    approval_rejected: bool = False
    fail_approval_check: bool = False


@dataclass(frozen=True)
class RoundRequest:
    adjustments: list[Adjustment] = field(default_factory=list)


@dataclass(frozen=True)
class Work:
    """Input of every Step of one department's branch."""

    index: int
    adjustment: Adjustment
    round: JoinRound
    started_at: str = ""  # set once the adjustment enters the ledger section
    draft_id: str = ""
    figures: str = ""


@dataclass(frozen=True)
class DepartmentOutcome:
    index: int
    department: str
    outcome: str
    reason: str = ""
    started_at: str = ""  # empty: never started being applied
    finished_at: str = ""


@dataclass(frozen=True)
class RoundReport:
    text: str
    outcomes: list[DepartmentOutcome] = field(default_factory=list)


# Two attempts per stage, as the finance rules require.
TWO_ATTEMPTS = RetryPolicy(maximum_attempts=2)
LEDGER_TOKEN = Channel("ledger-token", str)
ROUND_REPORT = Attribute("round-report", str)


def _stamp() -> str:
    """Audit timestamp for the report. Recorded, never used for decisions."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def _outcome(work: Work, outcome: str, reason: str = "", finished: bool = False) -> DepartmentOutcome:
    return DepartmentOutcome(
        work.index, work.adjustment.department, outcome, reason,
        work.started_at, _stamp() if work.started_at or finished else "",
    )


def _branch(index: int, adjustment: Adjustment):
    return lambda round_: StepMovement.of(CheckDepartmentApproval, Work(index, adjustment, round_))


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Hand out the single ledger token and start every department's approval check at once."
class OpenRevisionRound(Step[RoundRequest]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def execute(self, context: Context, input: RoundRequest) -> StepDecision:
        if not input.adjustments:
            return graceful_complete(RoundReport("No adjustments in this round."))
        LEDGER_TOKEN.publish(context, "ledger")  # exactly one token, before branches wait on it
        return go_to_many(*self.done.fork(
            context,
            [_branch(i, a) for i, a in enumerate(input.adjustments)],
            lambda round_: StepMovement.of(WriteRoundReport, round_),
        ))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Ask the department's approval service; a rejected adjustment is recorded and never applied."
class CheckDepartmentApproval(Step[Work]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def get_step_options(self) -> StepOptions:
        limit = timedelta(hours=12)  # a check can take hours
        return StepOptions(
            execute_method_timeout=limit,
            heartbeat_timeout=limit,
            execute_retry=RetryPolicy(maximum_attempts=2, total_duration=2 * limit + timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RecordApprovalFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        verdict = fakes.check_approval(input.adjustment)
        if not verdict.approved:
            return self.done.end_branch(context, input.round, _outcome(input, FAILED, verdict.reason))
        return go_to(EnterLedger, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Record an adjustment whose approval check kept failing; it never held the ledger."
class RecordApprovalFailure(Step[Work]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def execute(self, context: Context, input: Work) -> StepDecision:
        err = context.recovery_error
        reason = f"approval check failed: {err.detail if err else 'unknown'}"
        return self.done.end_branch(context, input.round, _outcome(input, FAILED, reason))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Take the ledger token so only one adjustment is between draft and save; no protected work here."
class EnterLedger(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(LEDGER_TOKEN.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=TWO_ATTEMPTS).on_execute_failure_proceed_to(ReleaseLedgerAfterFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(OpenRevisionDraft, Work(
            input.index, input.adjustment, input.round, started_at=_stamp()))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenRevisionDraft(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=TWO_ATTEMPTS).on_execute_failure_proceed_to(ReleaseLedgerAfterFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        draft_id = fakes.open_revision_draft(input.adjustment)
        return go_to(ComputeRevision, Work(
            input.index, input.adjustment, input.round, input.started_at, draft_id))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Compute the revised figures (slow); an obsolete adjustment is withdrawn instead."
class ComputeRevision(Step[Work]):
    def get_step_options(self) -> StepOptions:
        limit = timedelta(minutes=15)  # the call can take minutes
        return StepOptions(
            execute_method_timeout=limit,
            heartbeat_timeout=limit,
            execute_retry=RetryPolicy(maximum_attempts=2, total_duration=2 * limit + timedelta(minutes=5)),
        ).on_execute_failure_proceed_to(ReleaseLedgerAfterFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        result = fakes.compute_revision(input.adjustment, input.draft_id)
        if result.obsolete:
            return go_to(WithdrawObsoleteAdjustment, input)
        return go_to(SaveRevisedSheet, Work(
            input.index, input.adjustment, input.round, input.started_at, input.draft_id, result.figures))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Save the revised sheet, give the ledger token back and report it saved. Retried without recomputing."
class SaveRevisedSheet(Step[Work]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=TWO_ATTEMPTS).on_execute_failure_proceed_to(ReleaseLedgerAfterFailure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        fakes.save_revised_sheet(input.adjustment, input.draft_id, input.figures)
        LEDGER_TOKEN.publish(context, "ledger")
        return self.done.end_branch(context, input.round, _outcome(input, SAVED, finished=True))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Record the adjustment as withdrawn, save nothing and give the ledger token back."
class WithdrawObsoleteAdjustment(Step[Work]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def execute(self, context: Context, input: Work) -> StepDecision:
        LEDGER_TOKEN.publish(context, "ledger")
        return self.done.end_branch(context, input.round, _outcome(
            input, WITHDRAWN, "spreadsheet service reported the adjustment obsolete", finished=True))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"After a stage failed twice, record the adjustment as failed and give the ledger token back."
class ReleaseLedgerAfterFailure(Step[Work]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def execute(self, context: Context, input: Work) -> StepDecision:
        err = context.recovery_error
        stage = "unknown stage" if err is None else err.detail
        LEDGER_TOKEN.publish(context, "ledger")
        return self.done.end_branch(context, input.round, _outcome(
            input, FAILED, f"failed after 2 attempts: {stage}", finished=True))


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"When every department is settled, write the readable round report and complete."
class WriteRoundReport(Step[JoinRound]):
    def __init__(self, done: Join[DepartmentOutcome]) -> None:
        self.done = done

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.done.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        outcomes = sorted(self.done.branch_results(context, input), key=lambda o: o.index)
        lines = ["Budget revision round report", ""]
        for o in outcomes:
            span = f"started {o.started_at}, finished {o.finished_at}" if o.started_at else "never started (not applied)"
            note = f" - {o.reason}" if o.reason else ""
            lines.append(f"{o.department}: {o.outcome}{note} [{span}]")
        report = RoundReport("\n".join(lines), outcomes)
        ROUND_REPORT.set(context, report.text)
        return graceful_complete(report)


class BudgetRevisionRoundFlow(Flow[RoundRequest]):
    outcomes = Join("department-outcomes", DepartmentOutcome)

    def __init__(self) -> None:
        d = self.outcomes
        self.open_round = OpenRevisionRound(d)
        self.check_approval = CheckDepartmentApproval(d)
        self.record_approval_failure = RecordApprovalFailure(d)
        self.enter_ledger = EnterLedger()
        self.open_draft = OpenRevisionDraft()
        self.compute = ComputeRevision()
        self.save = SaveRevisedSheet(d)
        self.withdraw = WithdrawObsoleteAdjustment(d)
        self.release = ReleaseLedgerAfterFailure(d)
        self.write_report = WriteRoundReport(d)

    def get_steps(self) -> StepList[RoundRequest]:
        return StepList.start_step(self.open_round).other_steps(
            self.check_approval, self.record_approval_failure, self.enter_ledger,
            self.open_draft, self.compute, self.save, self.withdraw, self.release,
            self.write_report)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(self.outcomes, LEDGER_TOKEN, ROUND_REPORT)

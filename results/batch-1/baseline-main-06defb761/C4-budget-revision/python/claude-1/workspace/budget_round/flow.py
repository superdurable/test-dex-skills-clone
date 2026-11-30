"""Quarterly budget revision round as one Dex Flow.

Lifecycle: StartRound -> (per department, in parallel) CheckApproval -> AwaitTurn
-> OpenDraft -> ComputeRevision -> SaveSheet -> RecordOutcome; FinishRound joins
all departments and writes the report.

Only one department may be between OpenDraft and its end at a time. That span
crosses several Steps, so it is a critical section guarded by a single token
Channel: AwaitTurn takes the token, RecordOutcome (and nothing else) puts it
back, and every failure route of the section leads to RecordOutcome.
"""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, Join, JoinRound,
    PersistenceSchema, RetryPolicy, Step, StepDecision, StepList, StepMovement,
    StepOptions, Wait, go_to, go_to_many, graceful_complete, force_fail,
)

from .services import Adjustment, ApprovalService, SpreadsheetService

SAVED = "saved"
FAILED = "failed"
WITHDRAWN = "withdrawn"

MAX_ATTEMPTS = 2  # "After 2 failed attempts at any stage" the adjustment is failed.
RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=1.0,
    maximum_attempts=MAX_ATTEMPTS,
)


@dataclass(frozen=True)
class RoundRequest:
    adjustments: list[Adjustment] = field(default_factory=list)


@dataclass(frozen=True)
class DepartmentOutcome:
    department: str
    outcome: str  # saved | failed | withdrawn
    detail: str = ""
    started_at: str | None = None  # UTC ISO-8601; None when it never got its turn
    finished_at: str = ""


@dataclass(frozen=True)
class RoundReport:
    outcomes: list[DepartmentOutcome]
    text: str


@dataclass(frozen=True)
class Work:
    """Input of every per-department Step (failure routes need the same type)."""

    adjustment: Adjustment
    round: JoinRound
    index: int
    stage: str = ""
    started_at: str | None = None
    draft_id: str = ""
    revised_total_cents: int = 0
    outcome: str = ""
    detail: str = ""
    holds_turn: bool = False


TURN = Channel("applying-turn", str)  # holds exactly one token
OUTCOMES = Attribute("department-outcomes", list[DepartmentOutcome])
REPORT = Attribute("round-report", RoundReport)
DEPARTMENT_DONE = Join("department-done", str)

Clock = Callable[[], datetime]


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds")


def format_report(outcomes: list[DepartmentOutcome]) -> str:
    rows = [("Department", "Outcome", "Started", "Finished", "Detail")] + [
        (o.department, o.outcome, o.started_at or "-", o.finished_at, o.detail or "-")
        for o in outcomes
    ]
    widths = [max(len(r[i]) for r in rows) for i in range(5)]
    return "\n".join("  ".join(c.ljust(w) for c, w in zip(r, widths)).rstrip() for r in rows)


def _branch(work_input: Work):
    return lambda join_round: StepMovement.of(
        CheckApproval, Work(work_input.adjustment, join_round, work_input.index, "approval check")
    )


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Validate the round, put the single turn token in place and start one approval check per department."
class StartRound(Step[RoundRequest]):
    def execute(self, context: Context, input: RoundRequest) -> StepDecision:
        names = [a.department for a in input.adjustments]
        if any(not n or "/" in n for n in names) or len(set(names)) != len(names):
            return force_fail("department names must be unique, non-empty and contain no '/'")
        OUTCOMES.set(context, [])
        if not input.adjustments:
            report = RoundReport([], format_report([]))
            REPORT.set(context, report)
            return graceful_complete(report)
        TURN.publish(context, "turn")  # exactly one token, before any branch waits for it
        builders = [
            _branch(Work(a, JoinRound("", 0), i)) for i, a in enumerate(input.adjustments)
        ]
        return go_to_many(
            *DEPARTMENT_DONE.fork(
                context, builders, lambda join_round: StepMovement.of(FinishRound, join_round)
            )
        )


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Ask the department's approval service to check the adjustment (can take hours)."
class CheckApproval(Step[Work]):
    def __init__(self, approvals: ApprovalService, failure: "FailBeforeTurn") -> None:
        self.approvals = approvals
        self.failure = failure

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=12), execute_retry=RETRY
        ).on_execute_failure_proceed_to(self.failure)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        if not await self.approvals.check(input.adjustment):
            return go_to(RecordOutcome, _with(input, outcome=FAILED, detail="approval check did not pass"))
        return go_to(AwaitTurn, _with(input, stage="waiting for turn"))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Take the single turn token. Handoff only; no protected work."
class AwaitTurn(Step[Work]):
    def __init__(self, failure: "FailHoldingTurn", clock: Clock) -> None:
        self.failure = failure
        self.clock = clock

    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(TURN.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RETRY).on_execute_failure_proceed_to(self.failure)

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(
            OpenDraft,
            _with(input, stage="open draft", started_at=_iso(self.clock()), holds_turn=True),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft(Step[Work]):
    def __init__(self, sheets: SpreadsheetService, failure: "FailHoldingTurn") -> None:
        self.sheets = sheets
        self.failure = failure

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5), execute_retry=RETRY
        ).on_execute_failure_proceed_to(self.failure)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        draft_id = await self.sheets.open_draft(input.adjustment)
        return go_to(ComputeRevision, _with(input, stage="compute", draft_id=draft_id))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Compute the revised figures (slow). An obsolete adjustment is withdrawn."
class ComputeRevision(Step[Work]):
    def __init__(self, sheets: SpreadsheetService, failure: "FailHoldingTurn") -> None:
        self.sheets = sheets
        self.failure = failure

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=30), execute_retry=RETRY
        ).on_execute_failure_proceed_to(self.failure)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        result = await self.sheets.compute(input.draft_id, input.adjustment)
        if result.obsolete:
            return go_to(
                RecordOutcome, _with(input, outcome=WITHDRAWN, detail="adjustment reported obsolete")
            )
        return go_to(
            SaveSheet,
            _with(input, stage="save", revised_total_cents=result.revised_total_cents),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Save the revised sheet. A retry saves again without computing again."
class SaveSheet(Step[Work]):
    def __init__(self, sheets: SpreadsheetService, failure: "FailHoldingTurn") -> None:
        self.sheets = sheets
        self.failure = failure

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5), execute_retry=RETRY
        ).on_execute_failure_proceed_to(self.failure)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        await self.sheets.save(input.draft_id, input.adjustment, input.revised_total_cents)
        return go_to(RecordOutcome, _with(input, outcome=SAVED))


def _failure_detail(context: Context, input: Work) -> str:
    error = context.recovery_error
    reason = error.detail if error is not None else "unknown error"
    return f"{input.stage} failed after {MAX_ATTEMPTS} attempts: {reason}"


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"An adjustment failed before it took its turn; record it as failed."
class FailBeforeTurn(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(RecordOutcome, _with(input, outcome=FAILED, detail=_failure_detail(context, input)))


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"An adjustment failed while holding the turn; record it and hand the turn on."
class FailHoldingTurn(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(
            RecordOutcome,
            _with(input, outcome=FAILED, detail=_failure_detail(context, input), holds_turn=True),
        )


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record the department's outcome, release the turn if held, and report to the join."
class RecordOutcome(Step[Work]):
    def __init__(self, clock: Clock) -> None:
        self.clock = clock

    def get_step_options(self) -> StepOptions:
        # Branches write one shared list, so serialize the writers.
        return StepOptions(execute_lock_attributes=(OUTCOMES.lock(),))

    def execute(self, context: Context, input: Work) -> StepDecision:
        row = DepartmentOutcome(
            input.adjustment.department, input.outcome, input.detail,
            input.started_at, _iso(self.clock()),
        )
        OUTCOMES.set(context, [*OUTCOMES.get(context), row])
        if input.holds_turn:
            TURN.publish(context, "turn")
        return DEPARTMENT_DONE.end_branch(context, input.round, input.adjustment.department)


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"When every department is saved, failed or withdrawn, write the round report."
class FinishRound(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(DEPARTMENT_DONE.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        outcomes = list(OUTCOMES.get(context))
        report = RoundReport(outcomes, format_report(outcomes))
        REPORT.set(context, report)
        return graceful_complete(report)


def _with(work: Work, **changes) -> Work:
    return Work(**{**work.__dict__, **changes})


class BudgetRevisionRoundFlow(Flow[RoundRequest]):
    def __init__(
        self,
        approvals: ApprovalService | None = None,
        sheets: SpreadsheetService | None = None,
        clock: Clock = utc_now,
    ) -> None:
        approvals = approvals or ApprovalService()
        sheets = sheets or SpreadsheetService()
        self.fail_before_turn = FailBeforeTurn()
        self.fail_holding_turn = FailHoldingTurn()
        self.start_round = StartRound()
        self.check_approval = CheckApproval(approvals, self.fail_before_turn)
        self.await_turn = AwaitTurn(self.fail_holding_turn, clock)
        self.open_draft = OpenDraft(sheets, self.fail_holding_turn)
        self.compute_revision = ComputeRevision(sheets, self.fail_holding_turn)
        self.save_sheet = SaveSheet(sheets, self.fail_holding_turn)
        self.record_outcome = RecordOutcome(clock)
        self.finish_round = FinishRound()

    def get_steps(self) -> StepList[RoundRequest]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval, self.await_turn, self.open_draft, self.compute_revision,
            self.save_sheet, self.fail_before_turn, self.fail_holding_turn,
            self.record_outcome, self.finish_round,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TURN, OUTCOMES, REPORT, DEPARTMENT_DONE)

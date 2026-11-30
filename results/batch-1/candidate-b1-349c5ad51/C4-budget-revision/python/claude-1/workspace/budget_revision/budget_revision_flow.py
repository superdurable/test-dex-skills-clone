"""Quarterly budget revision round.

One Flow run is one round. Every department's approval check runs in parallel.
A department whose check passes waits for the single revision turn (a token
Channel), then opens a draft, computes, and saves, so two adjustments are never
between opening a draft and saving it at the same time. Every exit of the turn
returns the token. The round ends with a readable report.
"""

from dataclasses import dataclass, field
from datetime import timedelta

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
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from .fake_services import FakeApprovalService, FakeSpreadsheetService

SAVED = "saved"
FAILED = "failed"
WITHDRAWN = "withdrawn"
PENDING = "pending"

# Business rule: each stage is attempted twice, then the adjustment is failed.
STAGE_RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=2)


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_cents: int
    # Test flags for the fake spreadsheet service.
    fail_open_draft: bool = False
    obsolete: bool = False
    fail_save: bool = False


@dataclass(frozen=True)
class RoundRequest:
    adjustments: list[Adjustment] = field(default_factory=list)


@dataclass(frozen=True)
class Draft:
    adjustment: Adjustment
    started_at: str
    draft_id: str = ""


@dataclass(frozen=True)
class ComputedSheet:
    adjustment: Adjustment
    started_at: str
    draft_id: str
    figures: dict[str, int]


@dataclass(frozen=True)
class Settlement:
    """How one department ended. holds_turn says whether the token must return."""

    department: str
    outcome: str
    detail: str
    started_at: str
    holds_turn: bool


@dataclass(frozen=True)
class DepartmentOutcome:
    department: str
    outcome: str
    detail: str = ""
    started_at: str = ""
    finished_at: str = ""


@dataclass(frozen=True)
class OutcomeBook:
    entries: list[DepartmentOutcome] = field(default_factory=list)


ROUND_STATUS = Attribute("round-status", str)
OUTCOMES = Attribute("department-outcomes", OutcomeBook)
ROUND_REPORT = Attribute("round-report", str)
# Exactly one token: whoever consumes it holds the revision turn.
REVISION_TURN = Channel("revision-turn", str)
# One message per settled department.
SETTLED = Channel("settled-departments", str)


def replace_entry(book: OutcomeBook, entry: DepartmentOutcome) -> OutcomeBook:
    """Replace the department's entry in place, keeping the request order."""
    merged = [entry if e.department == entry.department else e for e in book.entries]
    if all(e.department != entry.department for e in book.entries):
        merged.append(entry)
    return OutcomeBook(entries=merged)


def render_report(book: OutcomeBook) -> str:
    counts = {SAVED: 0, FAILED: 0, WITHDRAWN: 0}
    lines = [
        "QUARTERLY BUDGET REVISION REPORT",
        "",
        f"{'Department':<20}{'Outcome':<11}{'Started applying':<22}{'Finished':<22}Note",
    ]
    for e in book.entries:
        counts[e.outcome] = counts.get(e.outcome, 0) + 1
        lines.append(
            f"{e.department:<20}{e.outcome.upper():<11}{(e.started_at or 'not applied'):<22}{e.finished_at:<22}{e.detail}"
        )
    lines.append("")
    lines.append(
        f"Total {len(book.entries)}: {counts[SAVED]} saved, {counts[FAILED]} failed, {counts[WITHDRAWN]} withdrawn."
    )
    return "\n".join(lines)


def stamp(context: Context | AsyncContext) -> str:
    return context.first_attempt_at.strftime("%Y-%m-%d %H:%M:%S UTC")


def failure_detail(context: Context | AsyncContext, stage: str) -> str:
    error = context.recovery_error
    return f"{stage} failed after 2 attempts: {error.detail if error is not None else 'unknown error'}"


# dex:group group-id:start group-label:"Start the round"
# dex:explanation text:"Register every department and start all approval checks in parallel."
class StartRound(Step[RoundRequest]):
    def execute(self, context: Context, input: RoundRequest) -> StepDecision:
        names = [a.department for a in input.adjustments]
        if len(set(names)) != len(names):
            ROUND_STATUS.set(context, "rejected: duplicate department")
            return force_fail("each department may appear only once in a round")
        ROUND_STATUS.set(context, "checking")
        OUTCOMES.set(
            context,
            OutcomeBook(entries=[DepartmentOutcome(department=n, outcome=PENDING) for n in names]),
        )
        REVISION_TURN.publish(context, "revision-turn")
        movements = [StepMovement.of(CheckApproval, a) for a in input.adjustments]
        if not movements:
            return go_to(CompileReport, 0)
        return go_to_many(*movements, StepMovement.of(CompileReport, len(movements)))


# dex:group group-id:check group-label:"Approval check"
# dex:explanation text:"Ask the department's approval service whether the adjustment may be applied."
class CheckApproval(Step[Adjustment]):
    def __init__(self, approvals: FakeApprovalService) -> None:
        self.approvals = approvals

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=24),
            execute_retry=STAGE_RETRY,
        ).on_execute_failure_proceed_to(FailCheck)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Adjustment
    ) -> StepDecision:
        if await self.approvals.check(input.department):
            return go_to(AwaitTurn, input)
        return go_to(
            RecordOutcome,
            Settlement(input.department, FAILED, "approval check did not pass", "", False),
        )


# dex:group group-id:check group-label:"Approval check"
# dex:explanation text:"Record an adjustment whose approval check kept failing."
class FailCheck(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        return go_to(
            RecordOutcome,
            Settlement(input.department, FAILED, failure_detail(context, "approval check"), "", False),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Take the single revision turn; this hand-off does no protected work."
class AwaitTurn(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(OUTCOMES.lock(),),
        ).on_execute_failure_proceed_to(FailTurn)

    def wait_for(self, context: Context, input: Adjustment) -> Wait:
        return Wait.until(REVISION_TURN.for_one())

    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        started = stamp(context)
        OUTCOMES.set(
            context,
            replace_entry(
                OUTCOMES.get(context),
                DepartmentOutcome(input.department, "applying", "", started, ""),
            ),
        )
        return go_to(OpenDraft, Draft(input, started))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Give the turn back when the hand-off itself failed."
class FailTurn(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        return go_to(
            RecordOutcome,
            Settlement(input.department, FAILED, failure_detail(context, "taking the turn"), "", True),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft(Step[Draft]):
    def __init__(self, sheets: FakeSpreadsheetService) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=STAGE_RETRY,
        ).on_execute_failure_proceed_to(FailOpenDraft)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Draft
    ) -> StepDecision:
        adjustment = input.adjustment
        draft_id = await self.sheets.open_draft(
            f"{context.flow_id}:{adjustment.department}:open", adjustment.department, adjustment.fail_open_draft
        )
        return go_to(ComputeFigures, Draft(adjustment, input.started_at, draft_id))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Record a department whose draft could not be opened and give the turn back."
class FailOpenDraft(Step[Draft]):
    def execute(self, context: Context, input: Draft) -> StepDecision:
        return go_to(
            RecordOutcome,
            Settlement(
                input.adjustment.department, FAILED, failure_detail(context, "opening the draft"), input.started_at, True
            ),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Compute the revised figures, or withdraw the adjustment if it is obsolete."
class ComputeFigures(Step[Draft]):
    def __init__(self, sheets: FakeSpreadsheetService) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=30),
            execute_retry=STAGE_RETRY,
        ).on_execute_failure_proceed_to(FailCompute)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Draft
    ) -> StepDecision:
        adjustment = input.adjustment
        result = await self.sheets.compute(
            input.draft_id, adjustment.department, adjustment.amount_cents, adjustment.obsolete
        )
        if result.obsolete:
            return go_to(
                RecordOutcome,
                Settlement(
                    adjustment.department, WITHDRAWN, "reported obsolete while computing; nothing saved", input.started_at, True
                ),
            )
        return go_to(SaveSheet, ComputedSheet(adjustment, input.started_at, input.draft_id, result.figures))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Record a department whose computation kept failing and give the turn back."
class FailCompute(Step[Draft]):
    def execute(self, context: Context, input: Draft) -> StepDecision:
        return go_to(
            RecordOutcome,
            Settlement(
                input.adjustment.department, FAILED, failure_detail(context, "computing"), input.started_at, True
            ),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Save the revised sheet; a failed save is retried without computing again."
class SaveSheet(Step[ComputedSheet]):
    def __init__(self, sheets: FakeSpreadsheetService) -> None:
        self.sheets = sheets

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=STAGE_RETRY,
        ).on_execute_failure_proceed_to(FailSave)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ComputedSheet
    ) -> StepDecision:
        adjustment = input.adjustment
        await self.sheets.save(input.draft_id, adjustment.department, input.figures, adjustment.fail_save)
        return go_to(
            RecordOutcome,
            Settlement(adjustment.department, SAVED, "", input.started_at, True),
        )


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Record a department whose save kept failing and give the turn back."
class FailSave(Step[ComputedSheet]):
    def execute(self, context: Context, input: ComputedSheet) -> StepDecision:
        return go_to(
            RecordOutcome,
            Settlement(
                input.adjustment.department, FAILED, failure_detail(context, "saving the sheet"), input.started_at, True
            ),
        )


# dex:group group-id:settle group-label:"Record outcome"
# dex:explanation text:"Record the department's outcome and give the revision turn back if it held it."
class RecordOutcome(Step[Settlement]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(OUTCOMES.lock(),))

    def execute(self, context: Context, input: Settlement) -> StepDecision:
        OUTCOMES.set(
            context,
            replace_entry(
                OUTCOMES.get(context),
                DepartmentOutcome(input.department, input.outcome, input.detail, input.started_at, stamp(context)),
            ),
        )
        SETTLED.publish(context, input.department)
        if input.holds_turn:
            REVISION_TURN.publish(context, "revision-turn")
        return dead_end()


# dex:group group-id:report group-label:"Round report"
# dex:explanation text:"When every department is settled, write the readable report and end the round."
class CompileReport(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        if input == 0:
            return Wait.skip_immediately()
        return Wait.until(SETTLED.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        report = render_report(OUTCOMES.get(context))
        ROUND_REPORT.set(context, report)
        ROUND_STATUS.set(context, "completed")
        return graceful_complete(report)


class BudgetRevisionRoundFlow(Flow[RoundRequest]):
    def __init__(self, approvals: FakeApprovalService, sheets: FakeSpreadsheetService) -> None:
        self.start_round = StartRound()
        self.check_approval = CheckApproval(approvals)
        self.fail_check = FailCheck()
        self.await_turn = AwaitTurn()
        self.fail_turn = FailTurn()
        self.open_draft = OpenDraft(sheets)
        self.fail_open_draft = FailOpenDraft()
        self.compute_figures = ComputeFigures(sheets)
        self.fail_compute = FailCompute()
        self.save_sheet = SaveSheet(sheets)
        self.fail_save = FailSave()
        self.record_outcome = RecordOutcome()
        self.compile_report = CompileReport()

    def get_steps(self) -> StepList[RoundRequest]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval,
            self.fail_check,
            self.await_turn,
            self.fail_turn,
            self.open_draft,
            self.fail_open_draft,
            self.compute_figures,
            self.fail_compute,
            self.save_sheet,
            self.fail_save,
            self.record_outcome,
            self.compile_report,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ROUND_STATUS, OUTCOMES, ROUND_REPORT, REVISION_TURN, SETTLED)

    # dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
    @rpc(name="GetDexSummary", timeout=timedelta(seconds=10))
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({"round-status": ROUND_STATUS.get(context)})

    # dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
    # dex:field attribute-key:round-report value-type:string editable:false description:"Report for finance staff"
    @rpc(name="GetDexDisplay", timeout=timedelta(seconds=10))
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult(
            {"round-status": ROUND_STATUS.get(context), "round-report": ROUND_REPORT.get(context)}
        )

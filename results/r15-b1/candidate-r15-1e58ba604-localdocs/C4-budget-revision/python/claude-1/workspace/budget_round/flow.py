"""BudgetRevisionRound: one quarterly revision round over the shared budget sheet."""
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end,
    go_to, go_to_many, graceful_complete,
)

from . import services


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float


@dataclass(frozen=True)
class RoundInput:
    adjustments: list[Adjustment]


@dataclass(frozen=True)
class Applying:
    """Input of every Step of the exclusive section (same type so one failure route fits)."""
    department: str
    amount_usd: float
    started_at: str = ""


@dataclass(frozen=True)
class DepartmentOutcome:
    department: str
    amount_usd: float
    outcome: str  # saved | failed | withdrawn | rejected
    detail: str = ""
    sheet_version: int | None = None
    started_at: str | None = None   # when applying began (draft opened)
    finished_at: str | None = None  # when applying ended


@dataclass(frozen=True)
class RoundReport:
    outcomes: list[DepartmentOutcome] = field(default_factory=list)
    text: str = ""


DEPARTMENTS = Attribute("departments", list[str])
OUTCOMES = AttributeMap("department-outcomes", DepartmentOutcome)
REPORT = Attribute("round-report", RoundReport)
TOKEN = Channel("sheet-token", str)           # exactly one token: the exclusive section
DONE = Channel("department-done", DepartmentOutcome)

H = timedelta(hours=1)
APPROVAL_OPTS = StepOptions(
    execute_method_timeout=4 * H + timedelta(minutes=30),
    heartbeat_timeout=5 * H,
    execute_retry=RetryPolicy(maximum_attempts=2, initial_interval=timedelta(seconds=1),
                              total_duration=24 * H),
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _call_opts(method_timeout: timedelta) -> StepOptions:
    return StepOptions(
        execute_method_timeout=method_timeout,
        heartbeat_timeout=method_timeout + timedelta(minutes=5),
        execute_retry=RetryPolicy(maximum_attempts=2, initial_interval=timedelta(seconds=1),
                                  total_duration=2 * H),
    )


def _finish(context: Context, a: Applying, outcome: str, detail: str = "",
            sheet_version: int | None = None, release_token: bool = True) -> None:
    """Record the department's final outcome and (if in the section) hand the token back,
    all in this method's single commit."""
    o = DepartmentOutcome(a.department, a.amount_usd, outcome, detail, sheet_version,
                          a.started_at or None, _now() if a.started_at else None)
    OUTCOMES.set(context, a.department, o)
    DONE.publish(context, o)
    if release_token:
        TOKEN.publish(context, "sheet")


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Publish the single sheet token and fan out one approval check per department."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        names = [a.department for a in input.adjustments]
        DEPARTMENTS.set(context, names)
        TOKEN.publish(context, "sheet")
        moves = [StepMovement.of(CheckApproval, Adjustment(a.department, a.amount_usd))
                 for a in input.adjustments]
        moves.append(StepMovement.of(FinishRound, len(names)))
        return go_to_many(*moves)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Ask the approval service about one department's adjustment (runs in parallel)."
class CheckApproval(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return APPROVAL_OPTS.on_execute_failure_proceed_to(ApprovalFailed)

    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        result = services.check_approval(input.department, input.amount_usd)
        if result == "passed":
            return go_to(AwaitSheet, Applying(input.department, input.amount_usd))
        _finish(context, Applying(input.department, input.amount_usd), "rejected",
                       f"approval result: {result}", release_token=False)
        return dead_end()


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Record a department whose approval check failed; it never touches the sheet."
class ApprovalFailed(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        err = context.recovery_error
        _finish(context, Applying(input.department, input.amount_usd), "failed",
                       f"approval check failed: {err.detail if err else ''}", release_token=False)
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Wait for the sheet token so adjustments are applied one at a time."
class AwaitSheet(Step[Applying]):
    def wait_for(self, context: Context, input: Applying) -> Wait:
        return Wait.until(TOKEN.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(OpenFailed)

    def execute(self, context: Context, input: Applying) -> StepDecision:
        # Pure handoff: no protected work here.
        return go_to(OpenDraft, Applying(input.department, input.amount_usd, _now()))


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Open the revision draft in the spreadsheet service."
class OpenDraft(Step[Applying]):
    def get_step_options(self) -> StepOptions:
        return _call_opts(timedelta(minutes=2)).on_execute_failure_proceed_to(OpenFailed)

    def execute(self, context: Context, input: Applying) -> StepDecision:
        services.open_draft(input.department, input.amount_usd)
        return go_to(ComputeFigures, input)


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Compute the revised figures; an obsolete adjustment is withdrawn."
class ComputeFigures(Step[Applying]):
    def get_step_options(self) -> StepOptions:
        return _call_opts(timedelta(minutes=10)).on_execute_failure_proceed_to(ComputeFailed)

    def execute(self, context: Context, input: Applying) -> StepDecision:
        try:
            services.compute(input.department)
        except services.AdjustmentObsolete:
            _finish(context, input, "withdrawn", "adjustment reported obsolete")
            return dead_end()
        return go_to(SaveSheet, input)


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Save the computed draft as the revised sheet and release the token."
class SaveSheet(Step[Applying]):
    def get_step_options(self) -> StepOptions:
        return _call_opts(timedelta(minutes=2)).on_execute_failure_proceed_to(SaveFailed)

    def execute(self, context: Context, input: Applying) -> StepDecision:
        version = services.save(input.department)
        _finish(context, input, "saved", sheet_version=version)
        return dead_end()


def _failed(context: Context, input: Applying, stage: str) -> None:
    err = context.recovery_error
    _finish(context, input, "failed", f"{stage} failed: {err.detail if err else ''}")


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Record a failed open-draft stage and release the token."
class OpenFailed(Step[Applying]):
    def execute(self, context: Context, input: Applying) -> StepDecision:
        _failed(context, input, "open draft")
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Record a failed compute stage and release the token."
class ComputeFailed(Step[Applying]):
    def execute(self, context: Context, input: Applying) -> StepDecision:
        _failed(context, input, "compute")
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Record a failed save stage and release the token."
class SaveFailed(Step[Applying]):
    def execute(self, context: Context, input: Applying) -> StepDecision:
        _failed(context, input, "save")
        return dead_end()


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"When every department is final, build the round report."
class FinishRound(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        if input == 0:
            return Wait.skip_immediately()
        return Wait.until(DONE.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        results = DONE.results(context) if input else []
        order = DEPARTMENTS.get(context) or []
        by_dep = {o.department: o for o in results}
        outcomes = [by_dep[d] for d in order if d in by_dep]
        lines = ["Budget revision round report", ""]
        for o in outcomes:
            lines.append(
                f"{o.department}: {o.outcome.upper()} (amount {o.amount_usd:+.2f} USD)"
                f" | started applying: {o.started_at or '-'} | finished: {o.finished_at or '-'}"
                + (f" | sheet v{o.sheet_version}" if o.sheet_version is not None else "")
                + (f" | {o.detail}" if o.detail else ""))
        report = RoundReport(outcomes, "\n".join(lines))
        REPORT.set(context, report)
        return graceful_complete(report)


class BudgetRevisionRound(Flow[RoundInput]):
    def __init__(self) -> None:
        self.start_round = StartRound()
        self.check_approval = CheckApproval()
        self.approval_failed = ApprovalFailed()
        self.await_sheet = AwaitSheet()
        self.open_draft = OpenDraft()
        self.compute_figures = ComputeFigures()
        self.save_sheet = SaveSheet()
        self.open_failed = OpenFailed()
        self.compute_failed = ComputeFailed()
        self.save_failed = SaveFailed()
        self.finish_round = FinishRound()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval, self.approval_failed, self.await_sheet, self.open_draft,
            self.compute_figures, self.save_sheet, self.open_failed, self.compute_failed,
            self.save_failed, self.finish_round)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DEPARTMENTS, OUTCOMES, REPORT, TOKEN, DONE)

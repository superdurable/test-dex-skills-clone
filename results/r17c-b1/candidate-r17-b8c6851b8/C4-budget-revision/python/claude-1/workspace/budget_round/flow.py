"""Quarterly budget revision round as one Dex Flow."""
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    dead_end, force_fail, go_to, go_to_many, graceful_complete,
)

from . import services

# Outcomes
SAVED, FAILED, WITHDRAWN = "saved", "failed", "withdrawn"


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float
    started_at: str = ""  # set when the adjustment takes its spreadsheet turn


@dataclass(frozen=True)
class RoundInput:
    adjustments: list[Adjustment] = field(default_factory=list)


@dataclass(frozen=True)
class DepartmentRecord:
    department: str
    amount_usd: float
    status: str  # approving | waiting | applying | saved | failed | withdrawn
    detail: str = ""
    sheet_version: int | None = None
    applying_started_at: str | None = None
    applying_finished_at: str | None = None


@dataclass(frozen=True)
class RoundReport:
    outcomes: list[DepartmentRecord] = field(default_factory=list)
    generated_at: str = ""


DEPARTMENTS = Attribute("departments", list[str])
RECORDS = AttributeMap("department-records", DepartmentRecord)
REPORT = Attribute("round-report", RoundReport)
DONE = Channel("adjustment-done", DepartmentRecord)  # one message per finished adjustment
TOKEN = Channel("spreadsheet-token", str)  # exactly one token: only its holder may have an open draft


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _finish(context, rec: Adjustment, status: str, detail: str = "",
            sheet_version: int | None = None, applied: bool = True) -> None:
    final = DepartmentRecord(
        rec.department, rec.amount_usd, status, detail, sheet_version,
        rec.started_at or None, _now() if applied else None,
    )
    RECORDS.set(context, rec.department, final)
    DONE.publish(context, final)


def _err(context) -> str:
    e = context.recovery_error
    return e.detail if e is not None else "unknown error"


def _rec(a: Adjustment) -> DepartmentRecord:
    return DepartmentRecord(a.department, a.amount_usd, "approving")


def _two_tries(timeout: timedelta) -> StepOptions:
    # every stage: 2 attempts, then the failure route records "failed"
    return StepOptions(
        execute_method_timeout=timeout,
        heartbeat_timeout=timeout,
        execute_retry=RetryPolicy(maximum_attempts=2, total_duration=timedelta(hours=24)),
    )


# ---- after approval: failures that never held the token -------------------
# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Record an adjustment whose approval failed or was not passed; never held the spreadsheet."
class RecordNotApplied(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        detail = _err(context) if context.recovery_error is not None else "approval not passed"
        _finish(context, input, FAILED, detail, applied=False)
        return dead_end()


# ---- section release steps (always return the token) ----------------------
# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Record a failed adjustment and give the spreadsheet turn back."
class ReleaseFailed(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        _finish(context, input, FAILED, _err(context))
        TOKEN.publish(context, "sheet")
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Record a withdrawn (obsolete) adjustment and give the spreadsheet turn back."
class ReleaseWithdrawn(Step[Adjustment]):
    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        _finish(context, input, WITHDRAWN, "adjustment reported obsolete while computing")
        TOKEN.publish(context, "sheet")
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Save the computed draft, record the result and give the spreadsheet turn back."
class SaveSheet(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return _two_tries(timedelta(minutes=5)).on_execute_failure_proceed_to(ReleaseFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:  # type: ignore[override]
        saved = await services.save(input.department)
        _finish(context, input, SAVED, "", saved.sheet_version)
        TOKEN.publish(context, "sheet")
        return dead_end()


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Compute the revised figures in the open draft (slow call)."
class ComputeFigures(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return _two_tries(timedelta(minutes=10)).on_execute_failure_proceed_to(ReleaseFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:  # type: ignore[override]
        try:
            await services.compute(input.department)
        except services.Obsolete:
            return go_to(ReleaseWithdrawn, input)
        return go_to(SaveSheet, input)


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return _two_tries(timedelta(minutes=2)).on_execute_failure_proceed_to(ReleaseFailed)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:  # type: ignore[override]
        await services.open_draft(input.department, input.amount_usd)
        return go_to(ComputeFigures, input)


# dex:group group-id:apply group-label:"Apply"
# dex:explanation text:"Wait for the spreadsheet turn; one adjustment at a time. Hand-off only."
class EnterSpreadsheet(Step[Adjustment]):
    def wait_for(self, context: Context, input: Adjustment) -> Wait:
        RECORDS.set(context, input.department, DepartmentRecord(
            input.department, input.amount_usd, "waiting", "approved; waiting for spreadsheet turn"))
        return Wait.until(TOKEN.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(ReleaseFailed)

    def execute(self, context: Context, input: Adjustment) -> StepDecision:
        started = _now()
        RECORDS.set(context, input.department, DepartmentRecord(
            input.department, input.amount_usd, "applying", "", None, started, None))
        return go_to(OpenDraft, replace(input, started_at=started))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Ask the department's approval service (up to 4 hours); all departments run in parallel."
class CheckApproval(Step[Adjustment]):
    def get_step_options(self) -> StepOptions:
        return _two_tries(timedelta(hours=5)).on_execute_failure_proceed_to(RecordNotApplied)

    async def execute(self, context: AsyncContext, input: Adjustment) -> StepDecision:  # type: ignore[override]
        result = await services.check_approval(input.department, input.amount_usd)
        if result != "passed":
            return go_to(RecordNotApplied, input)
        return go_to(EnterSpreadsheet, input)


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Wait until every adjustment is saved, failed or withdrawn, then publish the report."
class BuildReport(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(DONE.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        order = {d: i for i, d in enumerate(DEPARTMENTS.get(context) or [])}
        outcomes = sorted(DONE.results(context), key=lambda r: order.get(r.department, 0))
        report = RoundReport(outcomes, _now())
        REPORT.set(context, report)
        return graceful_complete(report)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Start all department approval checks at once and the report collector."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        names = [a.department for a in input.adjustments]
        if len(set(names)) != len(names):
            return force_fail("duplicate department in round")
        DEPARTMENTS.set(context, names)
        if not input.adjustments:
            report = RoundReport([], _now())
            REPORT.set(context, report)
            return graceful_complete(report)
        for a in input.adjustments:
            RECORDS.set(context, a.department, _rec(a))
        TOKEN.publish(context, "sheet")  # exactly one token, before any branch waits for it
        return go_to_many(
            StepMovement.of(BuildReport, len(input.adjustments)),
            *[StepMovement.of(CheckApproval, a) for a in input.adjustments],
        )


class BudgetRevisionRoundFlow(Flow[RoundInput]):
    def __init__(self) -> None:
        self.start_round = StartRound()
        self.check_approval = CheckApproval()
        self.record_not_applied = RecordNotApplied()
        self.enter = EnterSpreadsheet()
        self.open_draft = OpenDraft()
        self.compute = ComputeFigures()
        self.save = SaveSheet()
        self.release_failed = ReleaseFailed()
        self.release_withdrawn = ReleaseWithdrawn()
        self.build_report = BuildReport()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start_round).other_steps(
            self.check_approval, self.record_not_applied, self.enter, self.open_draft,
            self.compute, self.save, self.release_failed, self.release_withdrawn,
            self.build_report)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DEPARTMENTS, RECORDS, REPORT, DONE, TOKEN)


ROUND_FLOW = BudgetRevisionRoundFlow()

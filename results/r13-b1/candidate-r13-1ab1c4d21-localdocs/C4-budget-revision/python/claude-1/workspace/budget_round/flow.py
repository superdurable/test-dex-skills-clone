"""Quarterly budget revision round, modelled as one Dex Flow.

Per department: CheckApproval (all in parallel) -> AcquireTurn -> OpenDraft ->
ComputeFigures -> SaveSheet.  A single "turn" token in a Channel guarantees that
no two adjustments are between open-draft and save at the same time; every exit
of the critical section (saved, failed, withdrawn) returns the token.
Every department ends by posting one Record to the DONE channel; AwaitAll
collects them and produces the report.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

import httpx
from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RPCResult, RetryPolicy, dead_end, Step, StepDecision, StepList, StepMovement, StepOptions,
    Wait, force_fail, go_to, go_to_many, graceful_complete, rpc,
)

MAX_ATTEMPTS = 2  # "After 2 failed attempts at any stage, the adjustment is recorded as failed."


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_usd: float


@dataclass(frozen=True)
class RoundInput:
    adjustments: list[Adjustment] = field(default_factory=list)


@dataclass(frozen=True)
class Work:
    """Input travelling along one department's chain."""
    department: str
    amount_usd: float
    stage: str = "approval"        # approval | turn | open | compute | save (where a failure happened)
    holds_turn: bool = False       # True between AcquireTurn and the final step
    started_at: str = ""           # when applying started (turn acquired)
    draft_number: str = ""


@dataclass(frozen=True)
class Record:
    department: str
    amount_usd: float
    status: str                    # pending | approved | applying | saved | failed | withdrawn
    started_at: str = ""
    finished_at: str = ""
    detail: str = ""
    draft_number: str = ""
    sheet_version: int = 0


@dataclass(frozen=True)
class Report:
    outcomes: list[Record] = field(default_factory=list)
    saved: int = 0
    failed: int = 0
    withdrawn: int = 0
    text: str = ""


ROSTER = Attribute("roster", RoundInput)
RECORDS = AttributeMap("department-records", Record)
REPORT = Attribute("report", Report)
TURN = Channel("turn", bool)          # exactly one token: the right to be between open and save
DONE = Channel("department-done", Record)


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def post(path: str, body: dict, timeout: float) -> httpx.Response:
    async with httpx.AsyncClient(timeout=timeout) as http:
        return await http.post(base_url() + path, json=body)


def ok_json(resp: httpx.Response) -> dict:
    if resp.status_code != 200:
        raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:200]}")
    return resp.json()


def retry() -> RetryPolicy:
    return RetryPolicy(maximum_attempts=MAX_ATTEMPTS, total_duration=timedelta(hours=24))


def short_options(method_timeout: timedelta = timedelta(minutes=1)) -> StepOptions:
    return StepOptions(
        execute_method_timeout=method_timeout, heartbeat_timeout=method_timeout,
        execute_retry=retry(),
    ).on_execute_failure_proceed_to(RecordFailed)


def close_out(context: Context, rec: Record, work: Work) -> None:
    """Close one department: record, return the turn token if held, report to the round."""
    RECORDS.set(context, rec.department, rec)
    DONE.publish(context, rec)
    if work.holds_turn:
        TURN.publish(context, True)


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Record the roster, release the single turn token and start all approval checks in parallel."
class StartRound(Step[RoundInput]):
    def execute(self, context: Context, input: RoundInput) -> StepDecision:
        names = [a.department for a in input.adjustments]
        if any(not n or "/" in n for n in names) or len(set(names)) != len(names):
            return force_fail("departments must be unique, non-empty and contain no '/'")
        ROSTER.set(context, input)
        for a in input.adjustments:
            RECORDS.set(context, a.department, Record(a.department, a.amount_usd, "pending"))
        if not input.adjustments:
            REPORT.set(context, Report(text="No adjustments in this round."))
            return graceful_complete(Report(text="No adjustments in this round."))
        TURN.publish(context, True)
        moves = [StepMovement.of(CheckApproval, Work(a.department, a.amount_usd)) for a in input.adjustments]
        moves.append(StepMovement.of(AwaitAll, len(input.adjustments)))
        return go_to_many(*moves)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Ask the department's approval service (up to 4 hours); only a passed check goes on to be applied."
class CheckApproval(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return short_options(timedelta(hours=5))

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        data = ok_json(await post("/approvals/checks", {"department": input.department,
                                                        "amount_usd": input.amount_usd},
                                  timeout=4.5 * 3600))
        if data.get("result") != "passed":
            close_out(context, Record(input.department, input.amount_usd, "failed",
                                          finished_at=now_iso(),
                                          detail=f"approval not passed: {data.get('result')}"), input)
            return dead_end()
        RECORDS.set(context, input.department, Record(input.department, input.amount_usd, "approved"))
        return go_to(AcquireTurn, replace(input, stage="turn"))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Wait for the single turn token so adjustments are applied one at a time, each on the previous saved budget."
class AcquireTurn(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(TURN.for_one())

    def execute(self, context: Context, input: Work) -> StepDecision:
        started = now_iso()
        RECORDS.set(context, input.department,
                    Record(input.department, input.amount_usd, "applying", started_at=started))
        return go_to(OpenDraft, replace(input, stage="open", holds_turn=True, started_at=started))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return short_options()

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        data = ok_json(await post("/spreadsheet/revision-drafts",
                                  {"department": input.department, "amount_usd": input.amount_usd}, 30))
        return go_to(ComputeFigures, replace(input, stage="compute", draft_number=data.get("draft_number", "")))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Compute the revised figures (slow call); an obsolete adjustment is withdrawn."
class ComputeFigures(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return short_options(timedelta(minutes=10))

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        resp = await post("/spreadsheet/revision-drafts/compute", {"department": input.department}, 9 * 60)
        if resp.status_code == 409:
            try:
                obsolete = resp.json().get("outcome") == "obsolete"
            except ValueError:
                obsolete = False
            if obsolete:
                return go_to(RecordWithdrawn, input)
        ok_json(resp)
        return go_to(SaveSheet, replace(input, stage="save"))


# dex:group group-id:apply group-label:"Apply adjustment"
# dex:explanation text:"Save the computed draft as the revised sheet; retried on its own, never recomputed."
class SaveSheet(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return short_options()

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:  # type: ignore[override]
        data = ok_json(await post("/spreadsheet/revision-drafts/save", {"department": input.department}, 30))
        close_out(context, Record(input.department, input.amount_usd, "saved",
                                      started_at=input.started_at, finished_at=now_iso(),
                                      draft_number=input.draft_number,
                                      sheet_version=int(data.get("sheet_version", 0))), input)
        return dead_end()


# dex:group group-id:outcome group-label:"Outcome"
# dex:explanation text:"Record the adjustment as withdrawn (obsolete), return the turn token."
class RecordWithdrawn(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        close_out(context, Record(input.department, input.amount_usd, "withdrawn",
                                      started_at=input.started_at, finished_at=now_iso(),
                                      detail="adjustment is obsolete", draft_number=input.draft_number), input)
        return dead_end()


# dex:group group-id:outcome group-label:"Outcome"
# dex:explanation text:"Failure route of every stage: record the adjustment as failed and return the turn token if held."
class RecordFailed(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        err = context.recovery_error
        detail = f"stage '{input.stage}' failed after {MAX_ATTEMPTS} attempts: {err.detail if err else 'unknown'}"
        close_out(context, Record(input.department, input.amount_usd, "failed",
                                      started_at=input.started_at, finished_at=now_iso(),
                                      detail=detail, draft_number=input.draft_number), input)
        return dead_end()


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Wait until every department is saved, failed or withdrawn, then publish the round report."
class AwaitAll(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.until(DONE.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:
        recs = sorted(DONE.results(context), key=lambda r: r.department)
        report = build_report(recs)
        REPORT.set(context, report)
        return graceful_complete(report)


def build_report(recs: list[Record]) -> Report:
    lines = ["Budget revision round report", ""]
    for r in recs:
        lines.append(f"- {r.department} ({r.amount_usd:+,.2f} USD): {r.status.upper()}"
                     f" | started applying: {r.started_at or 'never'}"
                     f" | finished: {r.finished_at or 'n/a'}"
                     + (f" | sheet version {r.sheet_version}" if r.sheet_version else "")
                     + (f" | {r.detail}" if r.detail else ""))
    n = lambda s: sum(1 for r in recs if r.status == s)
    lines += ["", f"Saved: {n('saved')}, failed: {n('failed')}, withdrawn: {n('withdrawn')}"]
    return Report(recs, n("saved"), n("failed"), n("withdrawn"), "\n".join(lines))


@dataclass(frozen=True)
class RoundStatus:
    records: list[Record] = field(default_factory=list)
    report: Report | None = None


class BudgetRevisionRoundFlow(Flow[RoundInput]):
    def __init__(self) -> None:
        self.start = StartRound()
        self.check = CheckApproval()
        self.acquire = AcquireTurn()
        self.open = OpenDraft()
        self.compute = ComputeFigures()
        self.save = SaveSheet()
        self.withdrawn = RecordWithdrawn()
        self.failed = RecordFailed()
        self.await_all = AwaitAll()

    def get_steps(self) -> StepList[RoundInput]:
        return StepList.start_step(self.start).other_steps(
            self.check, self.acquire, self.open, self.compute, self.save,
            self.withdrawn, self.failed, self.await_all)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ROSTER, RECORDS, REPORT, TURN, DONE)

    @rpc(load_attribute_maps=(RECORDS,))
    def get_round_status(self, context: Context) -> RPCResult[RoundStatus]:
        roster = ROSTER.get(context)
        recs = []
        for a in roster.adjustments if roster else []:
            r = RECORDS.get(context, a.department)
            if r is not None:
                recs.append(r)
        return RPCResult(RoundStatus(recs, REPORT.get(context)))

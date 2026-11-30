"""StudyFlow: runs fieldwork on every panel and closes per the study kind."""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowStatus, PersistenceSchema,
    RPCInvokeOptions, RPCResult, Step, StepDecision, StepList, Timer, Wait, force_fail,
    go_to, graceful_complete, rpc,
)

from .common import STUDY_RECONCILE_SECONDS, Deps, fieldwork_number
from .fieldwork import (
    PANEL_ID, QUESTIONNAIRE, RESPONSE_COUNT, STATUS, FieldworkInput, FieldworkReport,
    fieldwork_start_options,
)

TERMINAL = ("completed", "failed", "stopped", "unknown")


@dataclass(frozen=True)
class StudyInput:
    study_number: str
    questionnaire: str
    kind: str  # "full" | "quick"
    panels: list[str]


@dataclass(frozen=True)
class PanelRecord:
    panel_id: str
    fieldwork_number: str
    run_id: str = ""
    status: str = "pending"  # pending|running|completed|failed|stopped|unknown
    response_count: int = 0
    stop_requested: bool = False
    detail: str = ""


@dataclass(frozen=True)
class PanelOutcome:
    panel_id: str
    fieldwork_number: str
    status: str  # completed | failed | stopped | unknown
    response_count: int = 0
    detail: str = ""


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    panels: list[PanelOutcome] = field(default_factory=list)  # fieldwork that ended
    stopped_fieldwork_numbers: list[str] = field(default_factory=list)  # quick studies


@dataclass(frozen=True)
class StudyProgress:
    phase: str  # starting | running | stopping | closed
    ended: int
    total: int


RECORDS = Attribute("panel-records", list[PanelRecord])
PROGRESS = Attribute("study-progress", StudyProgress)
REPORT = Attribute("study-report", StudyReport)
REPORTS = Channel("fieldwork-reports", FieldworkReport)


def needed(kind: str, total: int) -> int:
    return total if kind == "full" else (total + 1) // 2


def _ended(records: list[PanelRecord]) -> int:
    return sum(1 for r in records if r.status in TERMINAL)


# dex:group group-id:start group-label:"Start fieldwork"
# dex:explanation text:"Start (or claim) the fieldwork job of every panel."
class StartPanels(Step[StudyInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyInput
    ) -> StepDecision:
        if not 2 <= len(input.panels) <= 500 or len(set(input.panels)) != len(input.panels):
            return force_fail("a study needs 2 to 500 distinct panels")
        if input.kind not in ("full", "quick"):
            return force_fail("kind must be full or quick")
        client = self._deps.client
        records: list[PanelRecord] = []
        for i, panel_id in enumerate(input.panels):
            number = fieldwork_number(input.study_number, panel_id)
            fw = FieldworkInput(number, panel_id, input.questionnaire, context.flow_id)
            # Stable per logical start, so a retried Execute repeats the same start.
            request_id = f"{context.flow_id}:start:{number}"
            try:
                run_id = await client.start_flow(
                    self._deps.fieldwork_flow, number, fw, fieldwork_start_options(fw, request_id))
                records.append(PanelRecord(panel_id, number, run_id, "running"))
            except FlowAlreadyStartedError:
                # Someone else already runs this fieldwork number. Claim it only if it is the same
                # fieldwork (same panel and questionnaire); otherwise it is not ours.
                info = await client.describe_flow(number)
                vals = await client.get_attributes(number, PANEL_ID, QUESTIONNAIRE)
                same = (vals.get(PANEL_ID) == panel_id and vals.get(QUESTIONNAIRE) == input.questionnaire)
                if same and (await client.describe_flow(number)).run_id == info.run_id:
                    records.append(PanelRecord(panel_id, number, info.run_id, "running"))
                else:
                    records.append(PanelRecord(panel_id, number, "", "failed",
                                               detail="fieldwork number in use by other fieldwork"))
            await context.heartbeat(i)
        RECORDS.set(context, records)
        PROGRESS.set(context, StudyProgress("running", _ended(records), len(records)))
        return go_to(AwaitFieldwork, input)


# dex:group group-id:await group-label:"Await fieldwork"
# dex:explanation text:"Collect fieldwork reports; reconcile with job status; close or stop the rest."
class AwaitFieldwork(Step[StudyInput]):
    def __init__(self, deps: Deps) -> None:
        self._deps = deps

    def wait_for(self, context: Context, input: StudyInput) -> Wait:
        return Wait.any_of(REPORTS.at_least(1),
                           Timer.by_duration(timedelta(seconds=STUDY_RECONCILE_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyInput
    ) -> StepDecision:
        client = self._deps.client
        records = list(RECORDS.get(context))
        progress = PROGRESS.get(context)
        phase = progress.phase
        by_num = {r.fieldwork_number: i for i, r in enumerate(records)}

        if context.has_timer_fired():
            # Fast path (reports) is not enough: read the run status of each unfinished fieldwork.
            for i, r in enumerate(records):
                if r.status in TERMINAL:
                    continue
                records[i] = await self._reconcile(r)
                await context.heartbeat(i)
        else:
            for rep in REPORTS.results(context):
                i = by_num.get(rep.fieldwork_number)
                if i is None:
                    continue
                r = records[i]
                if r.status not in TERMINAL and r.run_id == rep.run_id:
                    records[i] = replace(r, status=rep.status, response_count=rep.response_count)

        total = len(records)
        ended = _ended(records)
        if phase == "running" and input.kind == "quick" and ended >= needed("quick", total):
            for i, r in enumerate(records):
                if r.status in TERMINAL:
                    continue
                try:
                    await client.invoke_rpc(
                        self._deps.fieldwork_flow.stop_fieldwork, r.fieldwork_number, "quick study closed",
                        options=RPCInvokeOptions(request_id=f"{context.flow_id}:stop:{r.fieldwork_number}"))
                except (FlowNotActiveOrNotFoundError, FlowClosingError):
                    pass  # already ended; the next reconcile reads how
                records[i] = replace(r, stop_requested=True)
                await context.heartbeat(i)
            phase = "stopping"

        RECORDS.set(context, records)
        PROGRESS.set(context, StudyProgress(phase, ended, total))
        if ended == total:
            return go_to(CloseStudy, input)
        return go_to(AwaitFieldwork, input)

    async def _reconcile(self, r: PanelRecord) -> PanelRecord:
        client = self._deps.client
        try:
            info = await client.describe_flow(r.fieldwork_number)
        except FlowNotActiveOrNotFoundError:
            return replace(r, status="unknown", detail="fieldwork job not found")
        if info.run_id != r.run_id:
            return replace(r, status="unknown", detail="fieldwork was restarted; earlier outcome not seen")
        if info.status == FlowStatus.RUNNING:
            return r
        if info.status == FlowStatus.COMPLETED:
            vals = await client.get_attributes(r.fieldwork_number, STATUS, RESPONSE_COUNT)
            st = vals.get(STATUS, "failed")
            return replace(r, status=st if st in TERMINAL else "failed",
                           response_count=vals.get(RESPONSE_COUNT, 0))
        return replace(r, status="failed", detail=f"fieldwork job closed as {info.status.value}")


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Build the report and close the study."
class CloseStudy(Step[StudyInput]):
    def execute(self, context: Context, input: StudyInput) -> StepDecision:
        records = RECORDS.get(context)
        stopped = [r.fieldwork_number for r in records if r.stop_requested and r.status == "stopped"]
        panels = [PanelOutcome(r.panel_id, r.fieldwork_number, r.status, r.response_count, r.detail)
                  for r in records if r.fieldwork_number not in stopped]
        report = StudyReport(input.study_number, input.kind, panels, stopped)
        REPORT.set(context, report)
        PROGRESS.set(context, StudyProgress("closed", _ended(records), len(records)))
        return graceful_complete(report)


class StudyFlow(Flow[StudyInput]):
    def __init__(self, deps: Deps) -> None:
        self.start_panels = StartPanels(deps)
        self.await_fieldwork = AwaitFieldwork(deps)
        self.close_study = CloseStudy()

    def get_steps(self) -> StepList[StudyInput]:
        return StepList.start_step(self.start_panels).other_steps(self.await_fieldwork, self.close_study)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RECORDS, PROGRESS, REPORT, REPORTS)

    @rpc(timeout=timedelta(seconds=10))
    def record_fieldwork_outcome(self, context: Context, report: FieldworkReport) -> RPCResult[str]:
        REPORTS.publish(context, report)
        return RPCResult("recorded")

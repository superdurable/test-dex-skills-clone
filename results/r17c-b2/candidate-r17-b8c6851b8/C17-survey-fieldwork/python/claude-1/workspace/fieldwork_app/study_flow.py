"""A survey study: starts fieldwork on every panel and closes by its kind (full or quick)."""
import asyncio
import os
from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Context, Flow, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, PersistenceSchema, Step,
    StepDecision, StepList, Timer, Wait, go_to, graceful_complete,
)

from .fieldwork_flow import (
    FW_REQUEST, FW_RESULT, FieldworkFlow, FieldworkRequest, fieldwork_start_options,
)

POLL_SECONDS = int(os.environ.get("STUDY_POLL_SECONDS", "5"))
BATCH = 25
CONCURRENCY = 10


@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: str  # "full" | "quick"
    panels: list[str]


def fieldwork_number(study_number: str, panel_id: str) -> str:
    return f"FW-{study_number}-{panel_id}"


@dataclass(frozen=True)
class PanelRecord:
    panel_id: str
    fieldwork_number: str
    admission: str = "pending"  # pending | admitted | not_admitted
    run_id: str = ""
    state: str = ""  # "" = not ended | completed | failed | stopped | timed_out
    response_count: int = 0
    stop_requested: bool = False


@dataclass(frozen=True)
class StudyState:
    study_number: str
    kind: str
    phase: str = "starting"  # starting | running | stopping | closed
    records: list[PanelRecord] = field(default_factory=list)


@dataclass(frozen=True)
class PanelOutcome:
    panel_id: str
    fieldwork_number: str
    outcome: str  # completed | failed | stopped | timed_out
    response_count: int = 0


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    status: str  # in progress: starting | running | stopping; final: closed
    ended: list[PanelOutcome]
    still_running: list[str]  # fieldwork numbers
    stopped_by_study: list[str]  # fieldwork numbers stopped because a quick study closed
    not_admitted: list[str]  # panel ids whose fieldwork number was running with different details


STUDY_STATE = Attribute("study-state", StudyState)


def build_report(state: StudyState) -> StudyReport:
    ended, running, stopped, rejected = [], [], [], []
    for r in state.records:
        if r.admission == "not_admitted":
            rejected.append(r.panel_id)
        elif r.admission == "admitted":
            if not r.state:
                running.append(r.fieldwork_number)
            elif r.state == "stopped" and r.stop_requested:
                stopped.append(r.fieldwork_number)
            else:
                ended.append(PanelOutcome(r.panel_id, r.fieldwork_number, r.state, r.response_count))
    return StudyReport(state.study_number, state.kind, state.phase, ended, running, stopped, rejected)


class Deps:
    """Holds the Client the Steps use; set after the Client is built from the Registry."""
    client: AsyncClient


async def _start_one(deps: Deps, fieldwork: FieldworkFlow, request: StudyRequest, rec: PanelRecord) -> PanelRecord:
    details = FieldworkRequest(rec.fieldwork_number, rec.panel_id, request.questionnaire)
    opts = fieldwork_start_options(f"study:{request.study_number}:{rec.panel_id}").with_attribute(FW_REQUEST, details)
    client = deps.client
    for _ in range(5):
        try:
            run_id = await client.start_flow(fieldwork, rec.fieldwork_number, details, opts)
            return replace(rec, admission="admitted", run_id=run_id)
        except FlowAlreadyStartedError:
            pass
        # Someone else's fieldwork is running under this number: join it only if details match.
        try:
            info = await client.describe_flow(rec.fieldwork_number)
            if info.status != FlowStatus.RUNNING:
                continue  # closed meanwhile: start again
            existing = (await client.get_attributes(rec.fieldwork_number, FW_REQUEST, run_id=info.run_id)).get(FW_REQUEST)
        except FlowNotFoundError:
            continue
        if existing is not None and existing == details:
            return replace(rec, admission="admitted", run_id=info.run_id)
        return replace(rec, admission="not_admitted")
    raise RuntimeError(f"could not settle start of {rec.fieldwork_number}")


async def _reconcile(deps: Deps, rec: PanelRecord) -> PanelRecord:
    """Read the claimed run's status; a run that closed without a result counts as failed."""
    client = deps.client
    try:
        info = await client.describe_flow(rec.fieldwork_number, run_id=rec.run_id)
    except FlowNotFoundError:
        return replace(rec, state="failed")
    if info.status == FlowStatus.RUNNING:
        return rec
    try:
        values = await client.get_attributes(rec.fieldwork_number, FW_RESULT, run_id=rec.run_id)
        result = values.get(FW_RESULT)
    except FlowNotFoundError:
        result = None
    if result is None:
        return replace(rec, state="failed")
    return replace(rec, state=result.status, response_count=result.response_count)


async def _map(items, fn):
    sem = asyncio.Semaphore(CONCURRENCY)

    async def run(x):
        async with sem:
            return await fn(x)

    return list(await asyncio.gather(*(run(x) for x in items)))


def _unresolved(state: StudyState) -> list[PanelRecord]:
    return [r for r in state.records if r.admission == "admitted" and not r.state]


class StartPanels(Step[StudyRequest]):
    def __init__(self, deps: Deps, fieldwork: FieldworkFlow) -> None:
        self.deps, self.fieldwork = deps, fieldwork

    async def execute(self, context: AsyncContext, input: StudyRequest) -> StepDecision:  # type: ignore[override]
        state = STUDY_STATE.get(context)
        if state is None:
            state = StudyState(input.study_number, input.kind, "starting", [
                PanelRecord(p, fieldwork_number(input.study_number, p)) for p in input.panels])
        pending = [r for r in state.records if r.admission == "pending"][:BATCH]
        done = {r.panel_id: r for r in await _map(pending, lambda r: _start_one(self.deps, self.fieldwork, input, r))}
        records = [done.get(r.panel_id, r) for r in state.records]
        still_pending = any(r.admission == "pending" for r in records)
        state = replace(state, records=records, phase="starting" if still_pending else "running")
        STUDY_STATE.set(context, state)
        return go_to(StartPanels if still_pending else MonitorFieldwork, input)


class MonitorFieldwork(Step[StudyRequest]):
    def __init__(self, deps: Deps) -> None:
        self.deps = deps

    def wait_for(self, context: Context, input: StudyRequest) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=POLL_SECONDS)))

    async def execute(self, context: AsyncContext, input: StudyRequest) -> StepDecision:  # type: ignore[override]
        state = STUDY_STATE.get(context)
        updated = {r.panel_id: r for r in await _map(_unresolved(state), lambda r: _reconcile(self.deps, r))}
        state = replace(state, records=[updated.get(r.panel_id, r) for r in state.records])
        admitted = [r for r in state.records if r.admission == "admitted"]
        ended = [r for r in admitted if r.state]
        if input.kind == "quick":
            need = min(-(-len(input.panels) // 2), len(admitted))  # half rounded up, capped by admitted
        else:
            need = len(admitted)
        if len(ended) >= need:
            if len(ended) == len(admitted):
                return _close(context, state)
            state = replace(state, phase="stopping")
            STUDY_STATE.set(context, state)
            return go_to(StopRemaining, 0)  # type: ignore[arg-type]
        STUDY_STATE.set(context, state)
        return go_to(MonitorFieldwork, input)


class StopRemaining(Step[int]):
    """Quick study reached its target: stop every fieldwork still going, until all are ended."""

    def __init__(self, deps: Deps, fieldwork: FieldworkFlow) -> None:
        self.deps, self.fieldwork = deps, fieldwork

    def wait_for(self, context: Context, input: int) -> Wait:
        if input == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=POLL_SECONDS)))

    async def _stop_and_reconcile(self, rec: PanelRecord) -> PanelRecord:
        try:
            await self.deps.client.invoke_rpc(self.fieldwork.stop_fieldwork, rec.fieldwork_number, run_id=rec.run_id)
            rec = replace(rec, stop_requested=True)
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
            pass  # ended on its own meanwhile; reconcile below reads how
        return await _reconcile(self.deps, rec)

    async def execute(self, context: AsyncContext, input: int) -> StepDecision:  # type: ignore[override]
        state = STUDY_STATE.get(context)
        updated = {r.panel_id: r for r in await _map(_unresolved(state), self._stop_and_reconcile)}
        state = replace(state, records=[updated.get(r.panel_id, r) for r in state.records])
        if _unresolved(state):
            STUDY_STATE.set(context, state)
            return go_to(StopRemaining, input + 1)
        return _close(context, state)


def _close(context: AsyncContext, state: StudyState) -> StepDecision:
    state = replace(state, phase="closed")
    STUDY_STATE.set(context, state)
    return graceful_complete(build_report(state))


class StudyFlow(Flow[StudyRequest]):
    def __init__(self, deps: Deps, fieldwork: FieldworkFlow) -> None:
        self.start_panels = StartPanels(deps, fieldwork)
        self.monitor = MonitorFieldwork(deps)
        self.stop_remaining = StopRemaining(deps, fieldwork)

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.start_panels).other_steps(self.monitor, self.stop_remaining)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY_STATE)

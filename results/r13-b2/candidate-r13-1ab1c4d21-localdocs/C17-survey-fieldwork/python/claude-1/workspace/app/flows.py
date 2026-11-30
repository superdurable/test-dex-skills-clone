"""Fieldwork job (one panel) and the Study that coordinates many of them."""
import asyncio
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, DexServiceError, Flow,
    FlowAlreadyStartedError, FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema,
    RPCResult, StartFlowOptions, Step, StepDecision, StepList, StepOptions, Timer,
    Wait, force_complete, force_fail, go_to, graceful_complete, rpc,
)

from .panel import PanelService

FIELDWORK_LIMIT = timedelta(days=30)
FIELDWORK_POLL = timedelta(seconds=30)
STUDY_POLL = timedelta(seconds=15)
STOP_POLL = timedelta(seconds=2)
CONCURRENCY = 25


def fieldwork_number(study_number: str, panel_id: str) -> str:
    return f"FW-{study_number}-{panel_id}"


# ----------------------------------------------------------------- fieldwork

@dataclass(frozen=True)
class FieldworkJob:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class PanelOutcome:
    panel_id: str
    fieldwork_number: str
    status: str  # completed | failed | stopped
    response_count: int = 0


JOB = Attribute("job", FieldworkJob)
OUTCOME = Attribute("outcome", PanelOutcome)
STOP_REQUESTS = Channel("stop-requests", bool)


def _outcome(job: FieldworkJob, data: dict) -> PanelOutcome | None:
    """None while running."""
    status = data.get("status")
    if status == "running":
        return None
    if status == "completed":
        return PanelOutcome(job.panel_id, job.fieldwork_number, "completed", int(data.get("response_count", 0)))
    if status == "stopped":
        return PanelOutcome(job.panel_id, job.fieldwork_number, "stopped")
    return PanelOutcome(job.panel_id, job.fieldwork_number, "failed")


class StartPanelFieldwork(Step[FieldworkJob]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel
        self.await_fieldwork: "AwaitFieldwork | None" = None

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkJob
    ) -> StepDecision:
        # Reference is stable across retries of this run; a retried/reopened run gets a new one.
        await self.panel.start(f"{context.flow_id}:{context.run_id}", input.fieldwork_number,
                               input.panel_id, input.questionnaire)
        assert self.await_fieldwork is not None
        return go_to(self.await_fieldwork, input)


class AwaitFieldwork(Step[FieldworkJob]):
    def __init__(self, panel: PanelService) -> None:
        self.panel = panel

    def wait_for(self, context: Context, input: FieldworkJob) -> Wait:
        return Wait.any_of(Timer.by_duration(FIELDWORK_POLL), STOP_REQUESTS.for_one())

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkJob
    ) -> StepDecision:
        if not context.has_timer_fired() and STOP_REQUESTS.results(context):
            await self.panel.stop(input.fieldwork_number)
        outcome = _outcome(input, await self.panel.status(input.fieldwork_number))
        if outcome is None:
            return go_to(self, input)
        OUTCOME.set(context, outcome)
        return graceful_complete(outcome)


class FieldworkFlow(Flow[FieldworkJob]):
    """One fieldwork on one panel; Flow ID is the fieldwork number."""

    def __init__(self, panel: PanelService) -> None:
        self.panel = panel
        self.start_panel = StartPanelFieldwork(panel)
        self.await_fieldwork = AwaitFieldwork(panel)
        self.start_panel.await_fieldwork = self.await_fieldwork

    def get_steps(self) -> StepList[FieldworkJob]:
        return StepList.start_step(self.start_panel).other_steps(self.await_fieldwork)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, OUTCOME, STOP_REQUESTS)

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """30 days elapsed: end the fieldwork (and its payments) at the panel."""
        job = JOB.get(context)
        await self.panel.stop(job.fieldwork_number)
        outcome = _outcome(job, await self.panel.status(job.fieldwork_number))
        if outcome is None:
            raise RuntimeError("fieldwork still running after stop")
        OUTCOME.set(context, outcome)
        return force_complete(outcome)

    @rpc(timeout=timedelta(seconds=10))
    def stop_fieldwork(self, context: Context) -> RPCResult[bool]:
        STOP_REQUESTS.publish(context, True)
        return RPCResult(True)


def fieldwork_start_options(job: FieldworkJob, request_id: str) -> StartFlowOptions:
    return (StartFlowOptions(
        timeout=FIELDWORK_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        request_id=request_id,
        ignore_already_started=True,
    ).with_attribute(JOB, job))


# --------------------------------------------------------------------- study

@dataclass(frozen=True)
class StudyInput:
    study_number: str
    questionnaire: str
    kind: str  # full | quick
    panels: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    # full: every panel; quick: the panels whose fieldwork ended
    panels: list[PanelOutcome] = field(default_factory=list)
    # quick only: fieldwork numbers that were stopped
    stopped_fieldwork_numbers: list[str] = field(default_factory=list)


STUDY_STATUS = Attribute("study-status", str)
ENDED = Attribute("ended", list[PanelOutcome])
STOPPED = Attribute("stopped", list[str])
REPORT = Attribute("report", StudyReport)


def needed_to_close(study: StudyInput) -> int:
    n = len(study.panels)
    return n if study.kind == "full" else (n + 1) // 2


class _Study:
    client: AsyncClient | None = None
    fieldwork: FieldworkFlow


async def _read_outcomes(client: AsyncClient, fw_numbers: dict[str, str]) -> dict[str, PanelOutcome]:
    """Read fieldwork results for {panel_id: fieldwork_number}; only ended ones returned."""
    sem = asyncio.Semaphore(CONCURRENCY)
    found: dict[str, PanelOutcome] = {}

    async def one(panel: str, fw: str) -> None:
        async with sem:
            try:
                values = await client.get_attributes(fw, OUTCOME)
            except DexServiceError:
                return
            o = values.get(OUTCOME)
            if o is not None and o.status:
                found[panel] = o

    await asyncio.gather(*(one(p, f) for p, f in fw_numbers.items()))
    return found


class StartAllFieldwork(Step[StudyInput]):
    def __init__(self, owner: _Study) -> None:
        self.owner = owner
        self.monitor: "MonitorFieldwork | None" = None

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30),
                           heartbeat_timeout=timedelta(minutes=2))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyInput
    ) -> StepDecision:
        client = self.owner.client
        assert client is not None and self.monitor is not None
        if not (2 <= len(input.panels) <= 500) or len(set(input.panels)) != len(input.panels) \
                or input.kind not in ("full", "quick"):
            return force_fail("invalid study: need 2-500 distinct panels and kind full|quick")
        sem = asyncio.Semaphore(CONCURRENCY)
        conflicts: list[PanelOutcome] = []

        async def start(panel: str) -> None:
            fw = fieldwork_number(input.study_number, panel)
            job = FieldworkJob(fw, panel, input.questionnaire)
            async with sem:
                try:
                    await client.start_flow(self.owner.fieldwork, fw, job, fieldwork_start_options(
                        job, f"study:{input.study_number}:{panel}"))
                except FlowAlreadyStartedError:
                    # Someone else's fieldwork is running under this number: join it if it is the same job.
                    existing = (await client.get_attributes(fw, JOB)).get(JOB)
                    if existing is None or existing.panel_id != panel or existing.questionnaire != input.questionnaire:
                        conflicts.append(PanelOutcome(panel, fw, "failed"))

        for i in range(0, len(input.panels), CONCURRENCY * 4):
            batch = input.panels[i:i + CONCURRENCY * 4]
            await asyncio.gather(*(start(p) for p in batch))
            await context.heartbeat(i)
        ENDED.set(context, conflicts)
        return go_to(self.monitor, input)


class MonitorFieldwork(Step[StudyInput]):
    def __init__(self, owner: _Study) -> None:
        self.owner = owner
        self.stop_remaining: "StopRemaining | None" = None
        self.report: "WriteReport | None" = None

    def wait_for(self, context: Context, input: StudyInput) -> Wait:
        return Wait.until(Timer.by_duration(STUDY_POLL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyInput
    ) -> StepDecision:
        client = self.owner.client
        assert client is not None and self.stop_remaining is not None and self.report is not None
        ended = {o.panel_id: o for o in (ENDED.get(context) or [])}
        pending = {p: fieldwork_number(input.study_number, p) for p in input.panels if p not in ended}
        ended.update(await _read_outcomes(client, pending))
        ENDED.set(context, list(ended.values()))
        if len(ended) >= needed_to_close(input):
            return go_to(self.report if len(ended) == len(input.panels) or input.kind == "full"
                         else self.stop_remaining, input)
        return go_to(self, input)


class StopRemaining(Step[StudyInput]):
    """Quick study: stop every fieldwork still going; repeat until each has ended."""

    def __init__(self, owner: _Study) -> None:
        self.owner = owner
        self.report: "WriteReport | None" = None

    def wait_for(self, context: Context, input: StudyInput) -> Wait:
        return Wait.until(Timer.by_duration(STOP_POLL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyInput
    ) -> StepDecision:
        client = self.owner.client
        assert client is not None and self.report is not None
        ended = {o.panel_id: o for o in (ENDED.get(context) or [])}
        stopped = list(STOPPED.get(context) or [])
        pending = {p: fieldwork_number(input.study_number, p) for p in input.panels if p not in ended}
        sem = asyncio.Semaphore(CONCURRENCY)

        async def stop(fw: str) -> None:
            async with sem:
                try:
                    await client.invoke_rpc(self.owner.fieldwork.stop_fieldwork, fw,
                                            options=_rpc_options(f"stop:{input.study_number}"))
                except DexServiceError:
                    pass  # already closed or briefly unavailable; the read below decides

        await asyncio.gather(*(stop(fw) for fw in pending.values()))
        for panel, o in (await _read_outcomes(client, pending)).items():
            if o.status == "stopped" and o.fieldwork_number not in stopped:
                stopped.append(o.fieldwork_number)  # stopped by us (or at least before it ended on its own)
            else:
                ended[panel] = o  # ended on its own meanwhile
            pending.pop(panel, None)
        ENDED.set(context, list(ended.values()))
        STOPPED.set(context, stopped)
        if all(p in ended or fieldwork_number(input.study_number, p) in stopped for p in input.panels):
            return go_to(self.report, input)
        return go_to(self, input)


def _rpc_options(request_id: str):
    from dex import RPCInvokeOptions
    return RPCInvokeOptions(request_id=request_id)


class WriteReport(Step[StudyInput]):
    def execute(self, context: Context, input: StudyInput) -> StepDecision:
        ended = {o.panel_id: o for o in (ENDED.get(context) or [])}
        stopped = list(STOPPED.get(context) or [])
        order = {p: i for i, p in enumerate(input.panels)}
        panels = sorted(ended.values(), key=lambda o: order.get(o.panel_id, 0))
        report = StudyReport(input.study_number, input.kind, panels,
                             stopped if input.kind == "quick" else [])
        REPORT.set(context, report)
        STUDY_STATUS.set(context, "closed")
        return graceful_complete(report)


class StudyFlow(Flow[StudyInput]):
    """One study; Flow ID is the study number."""

    def __init__(self, fieldwork: FieldworkFlow) -> None:
        self._owner = _Study()
        self._owner.fieldwork = fieldwork
        o = self._owner
        self.start_all = StartAllFieldwork(o)
        self.monitor = MonitorFieldwork(o)
        self.stop_remaining = StopRemaining(o)
        self.write_report = WriteReport()
        self.start_all.monitor = self.monitor
        self.monitor.stop_remaining = self.stop_remaining
        self.monitor.report = self.write_report
        self.stop_remaining.report = self.write_report

    def bind_client(self, client: AsyncClient) -> None:
        self._owner.client = client

    def get_steps(self) -> StepList[StudyInput]:
        return StepList.start_step(self.start_all).other_steps(
            self.monitor, self.stop_remaining, self.write_report)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY_STATUS, ENDED, STOPPED, REPORT)

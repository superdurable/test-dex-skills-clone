import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, PersistenceSchema, RPCInvokeOptions, Step, StepDecision, StepDurability,
    StepList, StepMovement, StepOptions, Timer, Wait, force_complete, go_to,
    go_to_many, dead_end,
)

from fieldwork import (
    OBSERVED_RUN, OUTCOME, FieldworkFlow, FieldworkOutcome, FieldworkRequest, dex_id, escape_id,
    fieldwork_id, start_fieldwork,
)


@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: str
    panels: list[str]


@dataclass(frozen=True)
class PanelRun:
    panel_id: str
    fieldwork_number: str
    run_id: str | None


@dataclass(frozen=True)
class PanelResult:
    panel_id: str
    fieldwork_number: str
    outcome: FieldworkOutcome


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    panels: list[PanelResult]
    stopped_fieldwork_numbers: list[str]


REQUEST = Attribute("study-request", StudyRequest)
CLAIMS = Attribute("panel-runs", list[PanelRun])
PHASE = Attribute("study-phase", str)
RESULTS = Attribute("panel-results", dict[str, PanelResult])
REPORT = Attribute("report", StudyReport)
LAUNCHED = Channel("launched-panels", PanelRun)
RECONCILE_INTERVAL = timedelta(seconds=2)
MAX_CONCURRENT_READS = 32


def study_id(number: str) -> str:
    return dex_id("study", number)


def panel_job(study: StudyRequest, panel_id: str) -> FieldworkRequest:
    study_component = escape_id(study.study_number, allow_hyphens=False)
    panel_component = escape_id(panel_id)
    return FieldworkRequest(
        f"FW-{study_component}-{panel_component}", panel_id, study.questionnaire
    )


def make_report(study: StudyRequest, results: dict[str, PanelResult]) -> StudyReport:
    panels = []
    stopped = []
    for panel_id in study.panels:
        result = results[panel_id]
        if result.outcome.status == "stopped":
            if study.kind == "quick":
                stopped.append(result.fieldwork_number)
                continue
            result = PanelResult(
                result.panel_id, result.fieldwork_number,
                FieldworkOutcome("failed", reason=result.outcome.reason or "stopped"),
            )
        panels.append(result)
    return StudyReport(study.study_number, study.kind, panels, stopped)


class FieldworkClient:
    def __init__(self, flow: FieldworkFlow) -> None:
        self.flow = flow
        self.client: AsyncClient

    async def launch(self, job: FieldworkRequest, request_id: str) -> PanelRun:
        try:
            run_id = await start_fieldwork(self.client, self.flow, job, request_id)
        except FlowAlreadyStartedError:
            run_id = None
        return PanelRun(job.panel_id, job.fieldwork_number, run_id)

    async def read(self, panel: PanelRun) -> PanelResult | None:
        if panel.run_id is None:
            outcome = FieldworkOutcome("failed", reason="fieldwork_identity_conflict")
        else:
            outcome = await self.read_exact_outcome(panel)
        if outcome is None:
            return None
        return PanelResult(panel.panel_id, panel.fieldwork_number, outcome)

    async def read_exact_outcome(self, panel: PanelRun) -> FieldworkOutcome | None:
        flow_id = fieldwork_id(panel.fieldwork_number)
        try:
            values = await self.client.get_attributes(flow_id, OBSERVED_RUN, OUTCOME)
            if values.get(OBSERVED_RUN) == panel.run_id:
                return values.get(OUTCOME)
        except FlowNotFoundError:
            pass
        # A later retry may now be the latest run. Resolve the original by ID.
        try:
            view = await self.client.invoke_rpc(
                self.flow.get_fieldwork, flow_id, run_id=panel.run_id,
            )
            return view.outcome
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return FieldworkOutcome("failed", reason="fieldwork_run_unavailable")

    async def reconcile(
        self, panels: list[PanelRun], results: dict[str, PanelResult],
    ) -> None:
        pending = [panel for panel in panels if panel.panel_id not in results]
        slots = asyncio.Semaphore(MAX_CONCURRENT_READS)

        async def read_panel(panel: PanelRun) -> None:
            async with slots:
                result = await self.read(panel)
            if result is not None:
                results[result.panel_id] = result

        async with asyncio.TaskGroup() as batch:
            for panel in pending:
                batch.create_task(read_panel(panel))

    async def stop(self, panel: PanelRun) -> None:
        assert panel.run_id is not None
        try:
            await self.client.invoke_rpc(
                self.flow.request_stop, fieldwork_id(panel.fieldwork_number),
                run_id=panel.run_id,
                options=RPCInvokeOptions(request_id="stop-fieldwork"),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
            # The exact-run read will distinguish finished work from a missing run.
            pass


# dex:group group-id:launch group-label:"Launch fieldwork"
# dex:explanation text:"Schedule one independently tracked fieldwork job per panel."
class StartStudy(Step[StudyRequest]):
    def execute(self, context: Context, input: StudyRequest) -> StepDecision:
        return go_to_many(
            StepMovement.of(AwaitLaunches, input),
            *(StepMovement.of(LaunchFieldwork, panel_job(input, panel)) for panel in input.panels),
        )


# dex:group group-id:launch group-label:"Launch fieldwork"
# dex:explanation text:"Start or join the matching fieldwork job and record the exact run."
class LaunchFieldwork(Step[FieldworkRequest]):
    def __init__(self, fieldwork: FieldworkClient) -> None:
        self.fieldwork = fieldwork

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_durability=StepDurability.SYNC)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        panel = await self.fieldwork.launch(input, f"study:{context.run_id}")
        LAUNCHED.publish(context, panel)
        return dead_end()


# dex:group group-id:launch group-label:"Launch fieldwork"
# dex:explanation text:"Collect all run references and start monitoring the claimed jobs."
class AwaitLaunches(Step[StudyRequest]):
    def wait_for(self, context: Context, input: StudyRequest) -> Wait:
        return Wait.until(LAUNCHED.for_n(len(input.panels)))

    def execute(self, context: Context, input: StudyRequest) -> StepDecision:
        CLAIMS.set(context, list(LAUNCHED.results(context)))
        PHASE.set(context, "fieldwork")
        return go_to(CollectPanelResults, input)


# dex:group group-id:results group-label:"Collect panel results"
# dex:explanation text:"Read outstanding run results and close a full study or start quick-study cleanup."
class CollectPanelResults(Step[StudyRequest]):
    def __init__(self, fieldwork: FieldworkClient) -> None:
        self.fieldwork = fieldwork

    def wait_for(self, context: Context, input: StudyRequest) -> Wait:
        return Wait.until(Timer.by_duration(RECONCILE_INTERVAL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest,
    ) -> StepDecision:
        panels = CLAIMS.get(context)
        results = RESULTS.get(context) or {}
        settled_before = len(results)
        await self.fieldwork.reconcile(panels, results)
        if len(results) != settled_before:
            RESULTS.set(context, results)

        if len(results) == len(input.panels):
            report = make_report(input, results)
            PHASE.set(context, "closed")
            REPORT.set(context, report)
            return force_complete(report)

        quorum = (len(input.panels) + 1) // 2
        if input.kind == "quick" and len(results) >= quorum:
            pending = [panel for panel in panels if panel.panel_id not in results]
            PHASE.set(context, "stopping")
            return go_to_many(
                StepMovement.of(FinalizeQuickStudy, input),
                *(StepMovement.of(StopOutstandingFieldwork, panel) for panel in pending),
            )
        return go_to(CollectPanelResults, input)


# dex:group group-id:cleanup group-label:"Stop outstanding fieldwork"
# dex:explanation text:"Request a stop on the outstanding fieldwork run."
class StopOutstandingFieldwork(Step[PanelRun]):
    def __init__(self, fieldwork: FieldworkClient) -> None:
        self.fieldwork = fieldwork

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PanelRun
    ) -> StepDecision:
        await self.fieldwork.stop(input)
        return dead_end()


# dex:group group-id:cleanup group-label:"Stop outstanding fieldwork"
# dex:explanation text:"Publish the quick-study report once all pending stops have settled."
class FinalizeQuickStudy(Step[StudyRequest]):
    def __init__(self, fieldwork: FieldworkClient) -> None:
        self.fieldwork = fieldwork

    def wait_for(self, context: Context, input: StudyRequest) -> Wait:
        return Wait.until(Timer.by_duration(RECONCILE_INTERVAL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest,
    ) -> StepDecision:
        results = RESULTS.get(context)
        settled_before = len(results)
        await self.fieldwork.reconcile(CLAIMS.get(context), results)
        if len(results) != settled_before:
            RESULTS.set(context, results)
        if len(results) < len(input.panels):
            return go_to(FinalizeQuickStudy, input)

        report = make_report(input, results)
        PHASE.set(context, "closed")
        REPORT.set(context, report)
        return force_complete(report)


class StudyFlow(Flow[StudyRequest]):
    def __init__(self, fieldwork: FieldworkClient) -> None:
        self.start_study = StartStudy()
        self.launch_fieldwork = LaunchFieldwork(fieldwork)
        self.await_launches = AwaitLaunches()
        self.collect_panel_results = CollectPanelResults(fieldwork)
        self.stop_outstanding_fieldwork = StopOutstandingFieldwork(fieldwork)
        self.finalize_quick_study = FinalizeQuickStudy(fieldwork)

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.start_study).other_steps(
            self.launch_fieldwork,
            self.await_launches,
            self.collect_panel_results,
            self.stop_outstanding_fieldwork,
            self.finalize_quick_study,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REQUEST, CLAIMS, PHASE, RESULTS, REPORT, LAUNCHED)

"""Survey coordination with independently addressable Dex fieldwork flows."""
from dataclasses import dataclass, asdict
from datetime import timedelta
import asyncio
import hashlib
import json
import sys
import os

from dex import (AsyncClient, AsyncContext, AsyncWorker, Attribute, BlobCacheConfig,
    Channel, ClientOptions, Context, Flow, FlowNotActiveOrNotFoundError,
    FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema, PullWorkerOptions,
    Registry, RPCResult, StartFlowOptions, Step, StepDecision, StepList,
    StepOptions, Wait, WorkerOptions, go_to, graceful_complete, open_blob_cache, rpc)


@dataclass(frozen=True)
class StudyInput:
    number: str
    questionnaire: str
    kind: str
    panels: list[str]

@dataclass(frozen=True)
class FieldworkInput:
    number: str
    panel: str
    questionnaire: str
    study_id: str = ""

@dataclass(frozen=True)
class Outcome:
    number: str
    panel: str
    status: str
    count: int = 0

@dataclass(frozen=True)
class Report:
    study_number: str
    ended: list[Outcome]
    stopped: list[str]

STUDY = Attribute("study", StudyInput)
REPORT = Attribute("report", Report)
RESULTS = Attribute("results", list[Outcome])
FIELD = Attribute("fieldwork", FieldworkInput)
OUTCOME = Attribute("outcome", Outcome)
EVENTS = Channel("fieldwork-ended", Outcome)
COMMANDS = Channel("fieldwork-commands", str)


def panel_count(panel: str, questionnaire: str) -> int:
    """Fixed stand-in for the panel service; replace with an idempotent integration."""
    return 42


def stop_panel(number: str) -> None:
    """Fixed stand-in for stopping respondent payments; keyed by fieldwork number."""
    return None


def field_id(study: str, panel: str) -> str:
    return "fieldwork-" + hashlib.sha256(json.dumps([study, panel]).encode()).hexdigest()


def start_options(request: object, timeout: bool = False) -> StartFlowOptions:
    encoded = json.dumps(asdict(request), sort_keys=True, separators=(",", ":"))
    return StartFlowOptions(request_id=hashlib.sha256(encoded.encode()).hexdigest(),
        ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW,
        timeout=timedelta(days=30) if timeout else None,
        timeout_policy=FlowTimeoutPolicy.HANDLER if timeout else FlowTimeoutPolicy.DEFAULT)


# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Record the fieldwork and request its panel count."
class StartFieldwork(Step[FieldworkInput]):
    def execute(self, context: Context, input: FieldworkInput) -> StepDecision:
        FIELD.set(context, input)
        return go_to(CheckPanel, input)

# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Ask the panel service for the completed response count."
class CheckPanel(Step[FieldworkInput]):
    def execute(self, context: Context, input: FieldworkInput) -> StepDecision:
        try:
            count = panel_count(input.panel, input.questionnaire)
            outcome = Outcome(input.number, input.panel, "completed", count)
        except Exception:
            outcome = Outcome(input.number, input.panel, "failed")
        return go_to(FinishFieldwork, outcome)

# dex:group group-id:fieldwork group-label:"Fieldwork"
# dex:explanation text:"Stop payments and notify the owning study of the final outcome."
class FinishFieldwork(Step[Outcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(OUTCOME.lock(),))

    def __init__(self, dependencies):
        self.dependencies = dependencies

    async def execute(self, context: AsyncContext, input: Outcome) -> StepDecision:
        if input.status in ("stopped", "expired"):
            stop_panel(input.number)
        OUTCOME.set(context, input)
        field = FIELD.get(context)
        if field and field.study_id:
            try:
                await self.dependencies.client.invoke_rpc(self.dependencies.study.record_fieldwork, field.study_id, input)
            except FlowNotActiveOrNotFoundError:
                pass
        return graceful_complete(input)

class Fieldwork(Flow[FieldworkInput]):
    def __init__(self, dependencies):
        self.start = StartFieldwork()
        self.check = CheckPanel()
        self.finish = FinishFieldwork(dependencies)

    def get_steps(self) -> StepList[FieldworkInput]:
        return StepList.start_step(self.start).other_steps(self.check, self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(FIELD, OUTCOME)

    @rpc(lock_attributes=(OUTCOME.lock(),))
    def stop_fieldwork(self, context: Context) -> RPCResult[bool]:
        field = FIELD.get(context)
        if not field or OUTCOME.get(context):
            return RPCResult(False)
        outcome = Outcome(field.number, field.panel, "stopped")
        from dex import StepMovement
        return RPCResult(True, (StepMovement.of(FinishFieldwork, outcome),)).with_canceling_steps(CheckPanel, FinishFieldwork)

    @rpc
    def retry_fieldwork(self, context: Context) -> RPCResult[bool]:
        field = FIELD.get(context)
        if not field:
            return RPCResult(False)
        from dex import StepMovement
        return RPCResult(True, (StepMovement.of(CheckPanel, field),)).with_canceling_steps(CheckPanel)

    def handle_timeout(self, context: Context) -> StepDecision:
        field = FIELD.get(context)
        if not field:
            return graceful_complete(Outcome(context.flow_id, "", "expired"))
        return go_to(FinishFieldwork, Outcome(field.number, field.panel, "expired"))

# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Start independently managed fieldwork for each panel."
class StartStudy(Step[StudyInput]):
    def __init__(self, dependencies):
        self.dependencies = dependencies

    async def execute(self, context: AsyncContext, input: StudyInput) -> StepDecision:
        if input.kind not in ("full", "quick") or not 2 <= len(input.panels) <= 500 or len(set(input.panels)) != len(input.panels):
            raise ValueError("kind must be full or quick; supply 2–500 distinct panels")
        STUDY.set(context, input)
        RESULTS.set(context, [])
        for panel in input.panels:
            number = field_id(input.number, panel)
            work = FieldworkInput(number, panel, input.questionnaire, context.flow_id)
            await self.dependencies.client.start_flow(self.dependencies.fieldwork, number, work, start_options(work, True))
        return go_to(CollectResults, None)

# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Collect terminal fieldwork outcomes until the study threshold is reached."
class CollectResults(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(EVENTS.at_least(1))

    def execute(self, context: Context, input: None) -> StepDecision:
        study = STUDY.get(context)
        results = RESULTS.get(context) or []
        known = {x.number for x in results}
        for event in EVENTS.results(context):
            if event.number not in known:
                results.append(event)
                known.add(event.number)
        RESULTS.set(context, results)
        threshold = len(study.panels) if study.kind == "full" else (len(study.panels) + 1) // 2
        if len(results) >= threshold:
            return go_to(CloseStudy, None)
        return go_to(CollectResults, None)

# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Stop remaining fieldwork and retain the study report."
class CloseStudy(Step[None]):
    def __init__(self, dependencies):
        self.dependencies = dependencies

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        study = STUDY.get(context)
        results = RESULTS.get(context) or []
        known = {x.number for x in results}
        stopped = []
        for panel in study.panels:
            number = field_id(study.number, panel)
            if number in known:
                continue
            try:
                await self.dependencies.client.invoke_rpc(self.dependencies.fieldwork.stop_fieldwork, number)
            except FlowNotActiveOrNotFoundError:
                pass
            await self.dependencies.client.wait_for_flow(number, timeout=timedelta(seconds=30))
            values = await self.dependencies.client.get_attributes(number, OUTCOME)
            outcome = values.get(OUTCOME)
            if outcome and outcome.status == "stopped":
                stopped.append(number)
            elif outcome:
                results.append(outcome)
            else:
                raise RuntimeError(f"Missing terminal outcome for {number}")
        report = Report(study.number, results, stopped)
        REPORT.set(context, report)
        return graceful_complete(report)

class Study(Flow[StudyInput]):
    def __init__(self, dependencies):
        self.start = StartStudy(dependencies)
        self.collect = CollectResults()
        self.close = CloseStudy(dependencies)

    def get_steps(self) -> StepList[StudyInput]:
        return StepList.start_step(self.start).other_steps(self.collect, self.close)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STUDY, RESULTS, REPORT, EVENTS)

    @rpc
    def record_fieldwork(self, context: Context, outcome: Outcome) -> None:
        EVENTS.publish(context, outcome)

class Dependencies:
    pass

async def main():
    if len(sys.argv) < 2:
        print('Usage: python app.py worker|start-study|start-fieldwork|stop|retry|report|fieldwork JSON_OR_ID')
        return
    deps = Dependencies()
    deps.study = Study(deps)
    deps.fieldwork = Fieldwork(deps)
    registry = Registry([deps.study, deps.fieldwork], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-cache', 1 << 28))
    address = os.environ.get('DEX_ADDRESS', 'localhost:8801')
    deps.client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = None
    task = None
    try:
        command = sys.argv[1]
        if command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
            print('Worker registered', flush=True)
            await task
        elif command == 'start-study':
            data = StudyInput(**json.loads(sys.argv[2]))
            if data.kind not in ('full', 'quick') or not 2 <= len(data.panels) <= 500 or len(set(data.panels)) != len(data.panels):
                raise ValueError('kind must be full or quick; supply 2–500 distinct panels')
            print(await deps.client.start_flow(deps.study, 'study-' + data.number, data, start_options(data)))
        elif command == 'start-fieldwork':
            data = FieldworkInput(**json.loads(sys.argv[2]))
            print(await deps.client.start_flow(deps.fieldwork, data.number, data, start_options(data, True)))
        elif command in ('stop', 'retry'):
            method = deps.fieldwork.stop_fieldwork if command == 'stop' else deps.fieldwork.retry_fieldwork
            print(await deps.client.invoke_rpc(method, sys.argv[2]))
        elif command in ('report', 'fieldwork'):
            attr = REPORT if command == 'report' else OUTCOME
            values = await deps.client.get_attributes(sys.argv[2], attr)
            print(values.get(attr))
        else:
            raise ValueError('unknown command')
    finally:
        if worker:
            await worker.close()
            if task and not task.done():
                await task
        await deps.client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())

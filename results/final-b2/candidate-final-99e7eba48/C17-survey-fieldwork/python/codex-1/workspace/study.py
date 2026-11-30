import asyncio
import hashlib
import json
from dataclasses import asdict, dataclass
from datetime import timedelta
from dex import (AsyncClient, AsyncContext, Attribute, Context, Flow, FlowAlreadyStartedError,
                 FlowNotActiveOrNotFoundError, FlowTimeoutPolicy, IdReusePolicy, LongPollTimeoutError,
                 PersistenceSchema, RetryPolicy, StartFlowOptions, Step, StepDecision, StepList,
                 StepOptions, graceful_complete, go_to)
from fieldwork import FieldworkFlow, FieldworkOutcome, FieldworkRequest, OUTCOME, REQUEST

@dataclass(frozen=True)
class StudyRequest:
    number: str
    questionnaire: str
    kind: str
    panels: list[str]

@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    ended: list[FieldworkOutcome]
    stopped: list[str]

@dataclass(frozen=True)
class Progress:
    ended: list[FieldworkOutcome]
    stop_intents: list[str]
    stopped: list[str]

REPORT = Attribute('study-report', StudyReport)

def fieldwork_number(study: str, panel: str) -> str:
    key = json.dumps([study, panel], separators=(',', ':'), ensure_ascii=True)
    return 'fieldwork-' + hashlib.sha256(key.encode()).hexdigest()[:32]

def start_options(request: FieldworkRequest) -> StartFlowOptions:
    key = json.dumps(asdict(request), sort_keys=True, separators=(',', ':'))
    return StartFlowOptions(timeout=timedelta(days=30), timeout_policy=FlowTimeoutPolicy.CANCEL,
                            id_reuse_policy=IdReusePolicy.DISALLOW, ignore_already_started=True,
                            request_id=hashlib.sha256(key.encode()).hexdigest()).with_attribute(REQUEST, request)

# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Start independently tracked fieldwork for every panel."
class LaunchFieldwork(Step[StudyRequest]):
    def __init__(self, client: AsyncClient, fieldwork: FieldworkFlow):
        self.client = client
        self.fieldwork = fieldwork

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=10),
                           heartbeat_timeout=timedelta(minutes=10),
                           execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=1)))

    async def execute(self, context: AsyncContext, input: StudyRequest) -> StepDecision:
        for panel in input.panels:
            req = FieldworkRequest(fieldwork_number(input.number, panel), panel, input.questionnaire)
            await self.client.start_flow(self.fieldwork, req.number, req, start_options(req))
        return go_to(ObserveFieldwork, input)

# dex:group group-id:study group-label:"Study"
# dex:explanation text:"Wait for panel results and stop unfinished fieldwork after a quick-study quorum."
class ObserveFieldwork(Step[StudyRequest]):
    def __init__(self, client: AsyncClient):
        self.client = client

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=31), heartbeat_timeout=timedelta(minutes=2),
                           execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(days=35)))

    async def execute(self, context: AsyncContext, input: StudyRequest) -> StepDecision:
        async def terminal(number: str):
            while True:
                try:
                    return await self.client.wait_for_flow(number, timeout=timedelta(seconds=30))
                except LongPollTimeoutError:
                    if context.is_cancellation_requested():
                        raise asyncio.CancelledError()
        numbers = {fieldwork_number(input.number, p): p for p in input.panels}
        tasks = {asyncio.create_task(terminal(n)): n for n in numbers}
        checkpoint = context.get_last_heartbeat_value(Progress) or Progress([], [], [])
        ended = {outcome.number: outcome for outcome in checkpoint.ended}
        stopped = list(checkpoint.stopped)
        stop_intents = list(checkpoint.stop_intents)
        for task, number in list(tasks.items()):
            if number in ended or number in stopped:
                task.cancel()
                tasks.pop(task)
        async def save():
            await context.heartbeat(Progress(list(ended.values()), stop_intents, stopped))
        target = len(numbers) if input.kind == 'full' else (len(numbers) + 1) // 2
        try:
            while tasks and len(ended) < target and not stop_intents:
                done, _ = await asyncio.wait(tasks, timeout=30, return_when=asyncio.FIRST_COMPLETED)
                await save()
                for task in done:
                    number = tasks.pop(task)
                    result = task.result()
                    attrs = await self.client.get_attributes(number, OUTCOME)
                    outcome = attrs.get(OUTCOME)
                    ended[number] = outcome or FieldworkOutcome(number, numbers[number], 'failed', reason=str(result.status))
                    await save()
            if input.kind == 'quick':
                # A child can finish between quorum and its stop. Reconcile its committed outcome.
                for task, number in list(tasks.items()):
                    if number not in stop_intents:
                        stop_intents.append(number)
                        await save()
                    try:
                        await self.client.stop_flow(number)
                    except FlowNotActiveOrNotFoundError:
                        pass
                    result = await terminal(number)
                    attrs = await self.client.get_attributes(number, OUTCOME)
                    outcome = attrs.get(OUTCOME)
                    if outcome is not None:
                        ended[number] = outcome
                    elif 'cancel' in str(result.status).lower():
                        stopped.append(number)
                    else:
                        ended[number] = FieldworkOutcome(number, numbers[number], 'failed', reason=str(result.status))
                    await save()
            report = StudyReport(input.number, input.kind, list(ended.values()), stopped)
            REPORT.set(context, report)
            return graceful_complete(report)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

class StudyFlow(Flow[StudyRequest]):
    def __init__(self, client: AsyncClient, fieldwork: FieldworkFlow):
        self.launch = LaunchFieldwork(client, fieldwork)
        self.observe = ObserveFieldwork(client)

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.launch).other_steps(self.observe)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REPORT)

"""Adoption and independently addressable home-visit Dex flows."""
import os
from dataclasses import dataclass
from datetime import timedelta
from dex import (AsyncClient, AsyncContext, AsyncWorker, Attribute, BlobCacheConfig,
    Channel, ClientOptions, Context, Flow, FlowTimeoutPolicy, IdReusePolicy, FlowNotActiveOrNotFoundError, FlowClosingError,
    PersistenceSchema, PullWorkerOptions, Registry, RPCResult, Step, StepDecision,
    StepList, StepMovement, StartFlowOptions, Timer, Wait, WorkerOptions,
    force_complete_if_channels_empty, go_to, graceful_complete, open_blob_cache, rpc)

@dataclass(frozen=True)
class Application:
    number: str
    applicant: str
    animal: str
    visit_number: str

@dataclass(frozen=True)
class Visit:
    number: str
    application_number: str = ""

@dataclass(frozen=True)
class VisitResult:
    visit_number: str
    passed: bool

APP = Attribute('application', Application)
STATUS = Attribute('status', str)
STOPPED = Attribute('stopped-visit-number', str)
VISIT = Attribute('visit', Visit)
OUTCOME = Attribute('visit-outcome', str)
WITHDRAW = Channel('withdraw', bool)
RESULT = Channel('visit-result', VisitResult)
DECISION = Channel('counselor-decision', bool)

# Fixed stand-in for the visit service. Replace with an idempotent service call.
def visit_service_result(visit_number: str) -> bool:
    return True

def visit_id(number: str) -> str:
    return 'visit-' + number

def application_id(number: str) -> str:
    return 'application-' + number

def visit_options(number: str, application_number: str = "") -> StartFlowOptions:
    return StartFlowOptions(timeout=timedelta(days=21), timeout_policy=FlowTimeoutPolicy.HANDLER,
                            id_reuse_policy=IdReusePolicy.DISALLOW, ignore_already_started=True, request_id='visit:' + number + ':' + application_number).with_attribute(VISIT, Visit(number, application_number))

# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Ask the visit service for its result."
class PerformVisit(Step[Visit]):
    def execute(self, context: Context, input: Visit) -> StepDecision:
        VISIT.set(context, input)
        OUTCOME.set(context, 'pass' if visit_service_result(input.number) else 'fail')
        return go_to(ReportVisit, input)

# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Report the recorded visit outcome to its application."
class ReportVisit(Step[Visit]):
    def __init__(self, wiring): self.wiring = wiring
    async def execute(self, context: AsyncContext, input: Visit) -> StepDecision:
        outcome = OUTCOME.get(context)
        if input.application_number:
            try:
                await self.wiring.client.invoke_rpc(self.wiring.application.record_visit_result,
                    application_id(input.application_number), VisitResult(input.number, outcome == 'pass'))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                pass
        return graceful_complete(outcome)

class HomeVisit(Flow[Visit]):
    def __init__(self, wiring):
        self.perform = PerformVisit(); self.report = ReportVisit(wiring)
    def get_steps(self): return StepList.start_step(self.perform).other_steps(self.report)
    def get_persistence_schema(self): return PersistenceSchema.of(VISIT, OUTCOME)
    def handle_timeout(self, context: Context) -> StepDecision:
        OUTCOME.set(context, 'fail')
        visit = VISIT.get(context)
        if visit is None:
            return graceful_complete('fail')
        return go_to(ReportVisit, visit)

# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Start the independently tracked home visit."
class ArrangeVisit(Step[Application]):
    def __init__(self, wiring): self.wiring = wiring
    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        APP.set(context, input)
        STATUS.set(context, 'home visit')
        await self.wiring.client.start_flow(self.wiring.visit, visit_id(input.visit_number),
            Visit(input.visit_number, input.number), visit_options(input.visit_number, input.number))
        return go_to(AwaitApplication, input)

# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Wait for withdrawal, the visit result, or a counselor decision."
class AwaitApplication(Step[Application]):
    def wait_for(self, context: Context, input: Application) -> Wait:
        return Wait.any_of(WITHDRAW.for_one(), RESULT.for_one(), DECISION.for_one())
    def execute(self, context: Context, input: Application) -> StepDecision:
        if WITHDRAW.results(context): return go_to(StopVisit, input)
        results = RESULT.results(context)
        if results and results[0].visit_number == input.visit_number:
            if not results[0].passed: return go_to(CloseApplication, 'declined')
            STATUS.set(context, 'awaiting counselor')
        decisions = DECISION.results(context)
        if decisions and STATUS.get(context) == 'awaiting counselor':
            return go_to(CloseApplication, 'approved' if decisions[0] else 'declined')
        return go_to(AwaitApplication, input)

# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Close only if no withdrawal is pending."
class CloseApplication(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        STATUS.set(context, input)
        return force_complete_if_channels_empty(input, StepMovement.of(HandleWithdrawal, None), WITHDRAW)

# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Handle a withdrawal that raced with closure."
class HandleWithdrawal(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(StopVisit, APP.get(context))

# dex:group group-id:application group-label:"Application"
# dex:explanation text:"Stop the visit before recording a withdrawn application."
class StopVisit(Step[Application]):
    def __init__(self, wiring): self.wiring = wiring
    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        try:
            await self.wiring.client.stop_flow(visit_id(input.visit_number))
            STOPPED.set(context, input.visit_number)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
        STATUS.set(context, 'withdrawn')
        return graceful_complete('withdrawn')

class AdoptionApplication(Flow[Application]):
    def __init__(self, wiring):
        self.arrange=ArrangeVisit(wiring); self.awaiting=AwaitApplication(); self.close=CloseApplication()
        self.handle=HandleWithdrawal(); self.stop=StopVisit(wiring)
    def get_steps(self): return StepList.start_step(self.arrange).other_steps(self.awaiting, self.close, self.handle, self.stop)
    def get_persistence_schema(self): return PersistenceSchema.of(APP, STATUS, STOPPED, WITHDRAW, RESULT, DECISION)
    @rpc
    def withdraw_application(self, context: Context) -> RPCResult[bool]:
        WITHDRAW.publish(context, True); return RPCResult(True)
    @rpc
    def record_visit_result(self, context: Context, result: VisitResult) -> RPCResult[bool]:
        RESULT.publish(context, result); return RPCResult(True)
    @rpc
    def decide_application(self, context: Context, approved: bool) -> RPCResult[bool]:
        if STATUS.get(context) != 'awaiting counselor': return RPCResult(False)
        DECISION.publish(context, approved); return RPCResult(True)

class Wiring:
    def __init__(self):
        self.application = AdoptionApplication(self); self.visit = HomeVisit(self)
        self.cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 30))
        self.registry = Registry([self.application, self.visit], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=os.environ.get('DEX_SERVER', '127.0.0.1:8803')))
    def worker(self):
        return AsyncWorker(self.registry, self.cache, WorkerOptions(server_address=os.environ.get('DEX_SERVER', '127.0.0.1:8803'), pull=PullWorkerOptions(max_concurrent_tasks=8)))

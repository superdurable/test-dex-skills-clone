import re
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow,
    FlowAlreadyStartedError, FlowTimeoutHandlerOptions, IdReusePolicy,
    PersistenceSchema, RPCResult, RetryPolicy, StartFlowOptions, Step,
    StepDecision, StepDurability, StepList, StepOptions, Timer, Wait, go_to,
    force_complete, rpc,
)

from panel_service import PanelService, PanelStatus


FIELDWORK_LIMIT = timedelta(days=30)
POLL_INTERVAL = timedelta(seconds=5)
STOP_RETRY_INTERVAL = timedelta(seconds=30)


@dataclass(frozen=True)
class FieldworkRequest:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class FieldworkOutcome:
    status: str
    response_count: int | None = None
    reason: str | None = None


@dataclass(frozen=True)
class FieldworkView:
    run_id: str
    job: FieldworkRequest
    status: str
    outcome: FieldworkOutcome | None


JOB = Attribute("job", FieldworkRequest)
OUTCOME = Attribute("outcome", FieldworkOutcome)
OBSERVED_RUN = Attribute("observed-run", str)
STARTED = Attribute("started", bool)
STOPPING = Attribute("stopping", bool)
STOP = Channel("stop", bool)


def escape_id(number: str, *, allow_hyphens: bool = True) -> str:
    pattern = r"[^a-zA-Z0-9.-]" if allow_hyphens else r"[^a-zA-Z0-9.]"
    return re.sub(pattern, lambda match: f"_{ord(match[0]):x}_", number)


def dex_id(prefix: str, number: str) -> str:
    return f"{prefix}-{escape_id(number)}"


def fieldwork_id(number: str) -> str:
    return dex_id("fieldwork", number)


def panel_outcome(status: PanelStatus, stop_reason: str | None = None) -> FieldworkOutcome:
    return FieldworkOutcome(
        status.status,
        status.response_count,
        stop_reason if status.status == "stopped" else None,
    )


def provider_options() -> StepOptions:
    return StepOptions(
        execute_method_timeout=timedelta(seconds=25),
        heartbeat_timeout=timedelta(seconds=25),
        execute_retry=RetryPolicy(total_duration=timedelta(minutes=2)),
        execute_durability=StepDurability.SYNC,
    )


# dex:group group-id:launch group-label:"Launch fieldwork"
# dex:explanation text:"Start the panel using a stable reference for this run."
class StartPanel(Step[FieldworkRequest]):
    def __init__(self, service: PanelService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return provider_options().on_execute_failure_proceed_to(RecoverPanel)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        status = await self.service.start(
            input.fieldwork_number, input.panel_id, input.questionnaire, context.run_id
        )
        OBSERVED_RUN.set(context, context.run_id)
        STARTED.set(context, True)
        if status.status == "running":
            return go_to(WatchPanel, input)
        outcome = panel_outcome(status)
        OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:monitor group-label:"Monitor fieldwork"
# dex:explanation text:"Check panel status on a timer or respond to a stop request."
class WatchPanel(Step[FieldworkRequest]):
    def __init__(self, service: PanelService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return provider_options().on_execute_failure_proceed_to(RecoverPanel)

    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.any_of(STOP.for_one(), Timer.by_duration(POLL_INTERVAL))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: FieldworkRequest
    ) -> StepDecision:
        if STOP.results(context):
            return go_to(StopPanel, "requested")
        status = await self.service.status(input.fieldwork_number)
        if status.status == "running":
            return go_to(WatchPanel, input)
        outcome = panel_outcome(status)
        OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:monitor group-label:"Monitor fieldwork"
# dex:explanation text:"Reconcile potentially active panel payments after a provider call exhausts its retries."
class RecoverPanel(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        STOPPING.set(context, True)
        return go_to(StopPanel, "provider_error")


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Stop panel payments and record the provider-confirmed terminal outcome."
class StopPanel(Step[str]):
    def __init__(self, service: PanelService) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=25),
            heartbeat_timeout=timedelta(seconds=25),
            execute_retry=RetryPolicy(total_duration=timedelta(minutes=2)),
            execute_lock_attributes=(OUTCOME.lock(),),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(RetryPanelStop)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        status = await self.service.stop(JOB.get(context).fieldwork_number)
        if status.status == "running":
            raise RuntimeError("Panel service still reports fieldwork running")
        outcome = panel_outcome(status, input)
        OBSERVED_RUN.set(context, context.run_id)
        OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Keep trying to stop payments after a sustained provider error."
class RetryPanelStop(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(STOP_RETRY_INTERVAL))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(StopPanel, input)


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self, service: PanelService) -> None:
        self.start_panel = StartPanel(service)
        self.watch_panel = WatchPanel(service)
        self.recover_panel = RecoverPanel()
        self.stop_panel = StopPanel(service)
        self.retry_panel_stop = RetryPanelStop()

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.start_panel).other_steps(
            self.watch_panel, self.recover_panel, self.stop_panel, self.retry_panel_stop
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, OUTCOME, OBSERVED_RUN, STARTED, STOPPING, STOP)

    def handle_timeout(self, context: Context) -> StepDecision:
        STOPPING.set(context, True)
        return go_to(StopPanel, "deadline").with_canceling_steps(
            StartPanel, WatchPanel, RecoverPanel, StopPanel, RetryPanelStop
        )

    @rpc
    def get_fieldwork(self, context: Context) -> RPCResult[FieldworkView]:
        outcome = OUTCOME.get(context)
        if outcome is not None:
            status = outcome.status
        elif STOPPING.get(context):
            status = "stopping"
        elif STARTED.get(context):
            status = "running"
        else:
            status = "starting"
        return RPCResult(FieldworkView(context.run_id, JOB.get(context), status, outcome))

    @rpc(is_transactional=True)
    def request_stop(self, context: Context) -> RPCResult[bool]:
        STOPPING.set(context, True)
        STOP.publish(context, True)
        return RPCResult(True)


async def start_fieldwork(
    client: AsyncClient,
    flow: FieldworkFlow,
    job: FieldworkRequest,
    request_id: str,
    *,
    retry: bool = False,
) -> str:
    options = StartFlowOptions(
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING if retry else IdReusePolicy.DISALLOW,
        timeout=FIELDWORK_LIMIT,
        timeout_handler_options=FlowTimeoutHandlerOptions(
            lock_attributes=(OUTCOME.lock(),),
            durability=StepDurability.SYNC,
        ),
    ).with_attribute(JOB, job)
    flow_id = fieldwork_id(job.fieldwork_number)
    try:
        return await client.start_flow(flow, flow_id, job, options)
    except FlowAlreadyStartedError:
        if retry:
            raise
        existing = await client.invoke_rpc(flow.get_fieldwork, flow_id)
        if existing.job != job:
            raise
        return existing.run_id

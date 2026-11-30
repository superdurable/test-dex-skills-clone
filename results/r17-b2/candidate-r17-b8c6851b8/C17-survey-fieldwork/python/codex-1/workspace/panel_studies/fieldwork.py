from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, force_complete, go_to, go_to_many, rpc,
)

from .models import FieldworkRequest, Outcome
from .provider import PanelService


FIELDWORK_REQUEST = Attribute("fieldwork-request", FieldworkRequest)
FIELDWORK_OUTCOME = Attribute("fieldwork-outcome", Outcome)
PROVIDER_STARTED = Attribute("provider-started", bool)
EARLY_STOP = Attribute("early-stop", str)
STOP_REQUESTED = Attribute("stop-requested", str)
STOP_CAUSE = Attribute("stop-cause", str)
STOP_SIGNALS = Channel("stop-signals", str)
FIELDWORK_DEADLINE = timedelta(days=30)
BACKOFF = timedelta(seconds=5)


PANEL_CALL_LIMIT = timedelta(seconds=12)
# Recovery Steps wait outside the lifecycle lock between provider attempts.
SINGLE_ATTEMPT = RetryPolicy(maximum_attempts=1)


# dex:group group-id:fieldwork group-label:"Run fieldwork"
# dex:explanation text:"Schedule the panel start and listen for a stop independently."
class OpenFieldwork(Step[FieldworkRequest]):
    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        return go_to_many(StepMovement.of(StartPanel, input), StepMovement.of(AwaitStop, None))


# dex:group group-id:fieldwork group-label:"Run fieldwork"
# dex:explanation text:"Start the provider job using the run's stable reference."
class StartPanel(Step[FieldworkRequest]):
    def __init__(self, provider: PanelService):
        self.provider = provider

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(PROVIDER_STARTED.lock(),),
            execute_retry=SINGLE_ATTEMPT,
            execute_method_timeout=PANEL_CALL_LIMIT,
            heartbeat_timeout=PANEL_CALL_LIMIT,
        ).on_execute_failure_proceed_to(RetryPanelStart)

    async def execute(self, context: AsyncContext, input: FieldworkRequest) -> StepDecision:
        await self.provider.start(input, context.run_id)
        PROVIDER_STARTED.set(context, True)
        early_stop = EARLY_STOP.get(context)
        if early_stop:
            return go_to(StopPanel, early_stop)
        return go_to(PollPanel, input)


# dex:group group-id:fieldwork group-label:"Run fieldwork"
# dex:explanation text:"Wait before reconciling an unconfirmed provider start."
class RetryPanelStart(Step[FieldworkRequest]):
    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.until(Timer.by_duration(BACKOFF))

    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        return go_to(StartPanel, input)


# dex:group group-id:fieldwork group-label:"Run fieldwork"
# dex:explanation text:"Read the provider status and record the terminal result."
class PollPanel(Step[FieldworkRequest]):
    def __init__(self, provider: PanelService, interval: timedelta):
        self.provider = provider
        self.interval = interval

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(PROVIDER_STARTED.lock(),),
            execute_retry=SINGLE_ATTEMPT,
            execute_method_timeout=PANEL_CALL_LIMIT,
            heartbeat_timeout=PANEL_CALL_LIMIT,
        ).on_execute_failure_proceed_to(RetryPanelPoll)

    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.until(Timer.by_duration(self.interval))

    async def execute(self, context: AsyncContext, input: FieldworkRequest) -> StepDecision:
        outcome = await self.provider.status(input.fieldwork_number, STOP_CAUSE.get(context) or "provider")
        if outcome is None:
            return go_to(PollPanel, input)
        FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:fieldwork group-label:"Run fieldwork"
# dex:explanation text:"Wait before retrying an unavailable status read."
class RetryPanelPoll(Step[FieldworkRequest]):
    def wait_for(self, context: Context, input: FieldworkRequest) -> Wait:
        return Wait.until(Timer.by_duration(BACKOFF))

    def execute(self, context: Context, input: FieldworkRequest) -> StepDecision:
        return go_to(PollPanel, input)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Wait for a user stop, a study stop, or the fieldwork deadline."
class AwaitStop(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(STOP_SIGNALS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        cause = STOP_SIGNALS.results(context)[0]
        STOP_CAUSE.set(context, cause)
        return go_to(StopPanel, cause)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Stop respondent payments and persist the provider's confirmed result."
class StopPanel(Step[str]):
    def __init__(self, provider: PanelService):
        self.provider = provider

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(PROVIDER_STARTED.lock(),),
            execute_retry=SINGLE_ATTEMPT,
            execute_method_timeout=PANEL_CALL_LIMIT,
            heartbeat_timeout=PANEL_CALL_LIMIT,
        ).on_execute_failure_proceed_to(RetryPanelStop)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        request = FIELDWORK_REQUEST.get(context)
        outcome = await self.provider.stop(request.fieldwork_number, input)
        if not PROVIDER_STARTED.get(context):
            EARLY_STOP.set(context, input)
            return dead_end()
        FIELDWORK_OUTCOME.set(context, outcome)
        return force_complete(outcome)


# dex:group group-id:stop group-label:"Stop fieldwork"
# dex:explanation text:"Wait before retrying an unconfirmed stop."
class RetryPanelStop(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(BACKOFF))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(StopPanel, input)


class FieldworkFlow(Flow[FieldworkRequest]):
    def __init__(self, provider: PanelService, interval: timedelta):
        self.open = OpenFieldwork()
        self.start = StartPanel(provider)
        self.poll = PollPanel(provider, interval)
        self.await_stop = AwaitStop()
        self.stop = StopPanel(provider)
        self.retry_start = RetryPanelStart()
        self.retry_poll = RetryPanelPoll()
        self.retry_stop = RetryPanelStop()

    def get_steps(self) -> StepList[FieldworkRequest]:
        return StepList.start_step(self.open).other_steps(
            self.start, self.poll, self.await_stop, self.stop, self.retry_start, self.retry_poll, self.retry_stop,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            FIELDWORK_REQUEST, FIELDWORK_OUTCOME, PROVIDER_STARTED, EARLY_STOP,
            STOP_REQUESTED, STOP_CAUSE, STOP_SIGNALS,
        )

    @rpc(lock_attributes=(STOP_REQUESTED.lock(),))
    def request_stop(self, context: Context, reason: str) -> RPCResult[str]:
        current = STOP_REQUESTED.get(context)
        if current:
            return RPCResult(current)
        STOP_REQUESTED.set(context, reason)
        STOP_SIGNALS.publish(context, reason)
        return RPCResult(reason)

    def handle_timeout(self, context: Context) -> StepDecision:
        STOP_SIGNALS.publish(context, "deadline")
        return dead_end()

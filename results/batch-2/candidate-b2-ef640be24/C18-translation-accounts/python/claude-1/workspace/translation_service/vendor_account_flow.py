"""One vendor account: at most 25 translations running, at most 500 documents waiting.

Lifecycle: the Flow ID is stable per account. Closing the intake stops new
translations, lets running ones finish, and then ends the run. A document
offered after that starts a new run (the account opens again).

State: the queue of waiting documents is a Channel (durable FIFO); the small
AccountState attribute holds the counters and the running ids, and is the
single lock every writer shares.
"""

from dataclasses import replace
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    go_to_many,
    rpc,
)

from translation_service.gateway import Gateway
from translation_service.models import (
    MAX_RUNNING_PER_ACCOUNT,
    MAX_WAITING_PER_ACCOUNT,
    RECENT_FINISHED_LIMIT,
    REFUSED_INTAKE_CLOSED,
    REFUSED_WAITING_LIST_FULL,
    AccountClosed,
    AccountStart,
    AccountState,
    CloseIntakeResult,
    OfferResult,
    TranslationRequest,
)

# Safety net for jobs that end without reporting (stopped by an operator, failed hard).
RECONCILE_INTERVAL = timedelta(minutes=1)
DISPATCH_RETRY = RetryPolicy(maximum_attempts=1000, total_duration=timedelta(days=30))

ACCOUNT_STATE = Attribute("account-state", AccountState)
WAITING_DOCUMENTS = Channel("waiting-documents", TranslationRequest)
FINISHED_TRANSLATIONS = Channel("finished-translations", str)
WAKE_UP = Channel("wake-up", str)


def _current(context: Context) -> AccountState:
    return ACCOUNT_STATE.get(context) or AccountState()


def _remember_finished(state: AccountState, ids: list[str]) -> list[str]:
    return [*state.recent_finished, *ids][-RECENT_FINISHED_LIMIT:]


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Start waiting documents while fewer than 25 run; shut down once closed and drained."
class DispatchTranslations(Step[AccountStart]):
    def __init__(self, gateway: Gateway) -> None:
        self._gateway = gateway

    def wait_for(self, context: Context, input: AccountStart) -> Wait:
        state = _current(context)
        conditions = [FINISHED_TRANSLATIONS.at_least(1), WAKE_UP.at_least(1)]
        if not state.closed and len(state.running) < MAX_RUNNING_PER_ACCOUNT:
            conditions.append(WAITING_DOCUMENTS.for_one())
        return Wait.any_of(*conditions)

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=DISPATCH_RETRY,
            execute_lock_attributes=(ACCOUNT_STATE.lock(),),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AccountStart
    ) -> StepDecision:
        state = _current(context)
        finished = FINISHED_TRANSLATIONS.results(context)
        running = [job for job in state.running if job not in finished]
        recent = _remember_finished(state, finished)
        waiting = state.waiting

        for request in WAITING_DOCUMENTS.results(context):
            if state.closed:
                # Intake was closed after this wait was armed: keep the document waiting.
                WAITING_DOCUMENTS.publish(context, request)
                continue
            waiting -= 1
            if request.translation_id in running or request.translation_id in recent:
                continue  # a repeated offer of a document already started or done
            await self._start_job(request)
            running.append(request.translation_id)

        state = replace(state, waiting=waiting, running=running, recent_finished=recent)
        ACCOUNT_STATE.set(context, state)
        if state.closed and not state.running and state.waiting == 0:
            return force_complete_if_channels_empty(
                AccountClosed(input.account_id),
                StepMovement.of(DispatchTranslations, input),
                WAITING_DOCUMENTS,
                FINISHED_TRANSLATIONS,
                WAKE_UP,
            )
        return go_to(DispatchTranslations, input)

    async def _start_job(self, request: TranslationRequest) -> None:
        job_flow = self._gateway.job_flow
        if job_flow is None:
            raise RuntimeError("Gateway used before the Flows were attached")
        await self._gateway.client.start_flow(
            job_flow,
            request.translation_id,
            request,
            StartFlowOptions(
                request_id=f"start-{request.translation_id}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )


# dex:group group-id:reconcile group-label:"Reconcile"
# dex:explanation text:"Free the slot of any running job that has ended without reporting."
class ReconcileRunningJobs(Step[AccountStart]):
    def __init__(self, gateway: Gateway) -> None:
        self._gateway = gateway

    def wait_for(self, context: Context, input: AccountStart) -> Wait:
        return Wait.until(Timer.by_duration(RECONCILE_INTERVAL))

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_lock_attributes=(ACCOUNT_STATE.lock(),),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AccountStart
    ) -> StepDecision:
        state = _current(context)
        ended: list[str] = []
        for translation_id in state.running:
            try:
                info = await self._gateway.client.describe_flow(translation_id)
            except FlowNotFoundError:
                ended.append(translation_id)
                continue
            if info.status is not FlowStatus.RUNNING:
                ended.append(translation_id)
        if ended:
            ACCOUNT_STATE.set(
                context,
                replace(
                    state,
                    running=[job for job in state.running if job not in ended],
                    recent_finished=_remember_finished(state, ended),
                ),
            )
            WAKE_UP.publish(context, "reconciled")
        return go_to(ReconcileRunningJobs, input)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Run dispatching and reconciliation side by side for the life of the account."
class OpenAccount(Step[AccountStart]):
    def execute(self, context: Context, input: AccountStart) -> StepDecision:
        return go_to_many(
            StepMovement.of(DispatchTranslations, input),
            StepMovement.of(ReconcileRunningJobs, input),
        )


class VendorAccountFlow(Flow[AccountStart]):
    def __init__(self, gateway: Gateway) -> None:
        self.open_account = OpenAccount()
        self.dispatch_translations = DispatchTranslations(gateway)
        self.reconcile_running_jobs = ReconcileRunningJobs(gateway)

    def get_steps(self) -> StepList[AccountStart]:
        return StepList.start_step(self.open_account).other_steps(
            self.dispatch_translations, self.reconcile_running_jobs
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            ACCOUNT_STATE, WAITING_DOCUMENTS, FINISHED_TRANSLATIONS, WAKE_UP
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(ACCOUNT_STATE.lock(),))
    def offer_document(
        self, context: Context, request: TranslationRequest
    ) -> RPCResult[OfferResult]:
        """Accept a document into the waiting list, or refuse it; refusing never loses it."""
        state = _current(context)
        if state.closed:
            if state.running:
                return RPCResult(OfferResult(False, REFUSED_INTAKE_CLOSED))
            # Closed and drained, but documents still wait: a new document opens the account.
            state = replace(state, closed=False)
            ACCOUNT_STATE.set(context, state)
            WAKE_UP.publish(context, "reopened")
        if state.waiting >= MAX_WAITING_PER_ACCOUNT:
            return RPCResult(OfferResult(False, REFUSED_WAITING_LIST_FULL))
        WAITING_DOCUMENTS.publish(context, request)
        ACCOUNT_STATE.set(context, replace(state, waiting=state.waiting + 1))
        return RPCResult(OfferResult(True))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(ACCOUNT_STATE.lock(),))
    def close_account_intake(self, context: Context) -> RPCResult[CloseIntakeResult]:
        """Stop starting translations; running ones finish, then the account shuts down."""
        state = _current(context)
        if not state.closed:
            ACCOUNT_STATE.set(context, replace(state, closed=True))
            WAKE_UP.publish(context, "closed")
        return RPCResult(CloseIntakeResult(not state.closed, len(state.running), state.waiting))

    @rpc(timeout=timedelta(seconds=10))
    def report_translation_finished(self, context: Context, translation_id: str) -> None:
        FINISHED_TRANSLATIONS.publish(context, translation_id)

"""One vendor account: admission, waiting list, concurrency limit, intake closing."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import timedelta
from typing import Any

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from .clients import ClientHolder
from .models import (
    DECISION_RETURN,
    DECISION_START,
    RECONCILE_INTERVAL,
    AccountChange,
    AccountLedger,
    AccountLimits,
    AccountRef,
    Notice,
    OfferOutcome,
)

LEDGER = Attribute("ledger", AccountLedger)
LIMITS = Attribute("limits", AccountLimits)
LEDGER_CHANGED = Channel("ledger-changed", str)

_NOTIFY_PARALLELISM = 20


def read_ledger(context: Context | AsyncContext) -> AccountLedger:
    return LEDGER.get(context) or AccountLedger()


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Wait for a ledger change or the periodic check, then route to the matching work."
class AwaitLedgerChange(Step[AccountRef]):
    def wait_for(self, context: Context, input: AccountRef) -> Wait:
        return Wait.any_of(LEDGER_CHANGED.at_least(1), Timer.by_duration(RECONCILE_INTERVAL))

    def execute(self, context: Context, input: AccountRef) -> StepDecision:
        if context.has_timer_fired():
            return go_to(ReconcileDocuments, input)
        return go_to(PromoteWaitingDocuments, AccountChange(input.account_id))


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Find documents whose translation job was stopped or closed without reporting back."
class ReconcileDocuments(Step[AccountRef]):
    def __init__(self, clients: ClientHolder) -> None:
        self._clients = clients

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=20)),
        ).on_execute_failure_proceed_to(AwaitLedgerChange)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AccountRef
    ) -> StepDecision:
        ledger = read_ledger(context)
        client = self._clients.get()
        gate = asyncio.Semaphore(_NOTIFY_PARALLELISM)

        async def is_gone(job_id: str) -> bool:
            async with gate:
                try:
                    info = await client.describe_flow(job_id)
                except FlowNotFoundError:
                    return True
                return info.status is not FlowStatus.RUNNING

        job_ids = [*ledger.running, *ledger.waiting]
        verdicts = await asyncio.gather(*(is_gone(job_id) for job_id in job_ids))
        gone = [job_id for job_id, is_closed in zip(job_ids, verdicts) if is_closed]
        return go_to(PromoteWaitingDocuments, AccountChange(input.account_id, gone_jobs=gone))


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Move waiting documents into free running slots, or hand them back when intake is closing."
class PromoteWaitingDocuments(Step[AccountChange]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(LEDGER.lock(),))

    def execute(self, context: Context, input: AccountChange) -> StepDecision:
        ledger = read_ledger(context)
        limits = LIMITS.get(context)
        gone = set(input.gone_jobs)
        waiting = [job for job in ledger.waiting if job not in gone]
        running = [job for job in ledger.running if job not in gone]
        outbox = [notice for notice in ledger.outbox if notice.job_id not in gone]

        if ledger.closing:
            # No new translation starts. Waiting documents go back to their jobs,
            # which offer themselves again later.
            outbox.extend(Notice(job, DECISION_RETURN) for job in waiting)
            waiting = []
        else:
            max_running = limits.max_running if limits is not None else 0
            while waiting and len(running) < max_running:
                job = waiting.pop(0)
                running.append(job)
                outbox.append(Notice(job, DECISION_START))

        LEDGER.set(context, replace(ledger, waiting=waiting, running=running, outbox=outbox))

        if outbox:
            return go_to(NotifyDocuments, AccountRef(input.account_id))
        if ledger.closing and not running:
            return graceful_complete("intake closed")
        return go_to(AwaitLedgerChange, AccountRef(input.account_id))


# dex:group group-id:notify group-label:"Notify jobs"
# dex:explanation text:"Tell each translation job whether it may start or must offer itself again."
class NotifyDocuments(Step[AccountRef]):
    def __init__(self, clients: ClientHolder, job_flow: Any) -> None:
        self._clients = clients
        self._job_flow = job_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=30)),
        ).on_execute_failure_proceed_to(AwaitLedgerChange)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AccountRef
    ) -> StepDecision:
        client = self._clients.get()
        outbox = read_ledger(context).outbox
        gate = asyncio.Semaphore(_NOTIFY_PARALLELISM)

        async def deliver(notice: Notice) -> bool:
            """Returns False when the job no longer exists as an active Flow."""
            async with gate:
                try:
                    await client.invoke_rpc(
                        self._job_flow.receive_account_decision, notice.job_id, notice.decision
                    )
                except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                    return False
                return True

        reached = await asyncio.gather(*(deliver(notice) for notice in outbox))
        gone = [n.job_id for n, ok in zip(outbox, reached) if not ok]
        return go_to(
            AcknowledgeNotifications,
            AccountChange(input.account_id, gone_jobs=gone, delivered=list(outbox)),
        )


# dex:group group-id:notify group-label:"Notify jobs"
# dex:explanation text:"Remove delivered notices from the outbox and forget jobs that no longer exist."
class AcknowledgeNotifications(Step[AccountChange]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(LEDGER.lock(),))

    def execute(self, context: Context, input: AccountChange) -> StepDecision:
        ledger = read_ledger(context)
        gone = set(input.gone_jobs)
        delivered = {(n.job_id, n.decision) for n in input.delivered}
        LEDGER.set(
            context,
            replace(
                ledger,
                waiting=[j for j in ledger.waiting if j not in gone],
                running=[j for j in ledger.running if j not in gone],
                outbox=[
                    n
                    for n in ledger.outbox
                    if (n.job_id, n.decision) not in delivered and n.job_id not in gone
                ],
            ),
        )
        return go_to(PromoteWaitingDocuments, AccountChange(input.account_id))


class VendorAccountFlow(Flow[AccountRef]):
    """Flow ID = account ID. Closing completes the Flow; the next offer starts a new run."""

    def __init__(self, clients: ClientHolder, job_flow: Any) -> None:
        self.await_ledger_change = AwaitLedgerChange()
        self.reconcile_documents = ReconcileDocuments(clients)
        self.promote_waiting_documents = PromoteWaitingDocuments()
        self.notify_documents = NotifyDocuments(clients, job_flow)
        self.acknowledge_notifications = AcknowledgeNotifications()

    def get_steps(self) -> StepList[AccountRef]:
        return StepList.start_step(self.await_ledger_change).other_steps(
            self.reconcile_documents,
            self.promote_waiting_documents,
            self.notify_documents,
            self.acknowledge_notifications,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LEDGER, LIMITS, LEDGER_CHANGED)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(LEDGER.lock(),))
    def offer_document(self, context: Context, job_id: str) -> RPCResult[OfferOutcome]:
        """Admit a document to the waiting list, or refuse it. Safe to repeat per job."""
        ledger = read_ledger(context)
        if ledger.closing:
            return RPCResult(OfferOutcome.CLOSING)
        if job_id in ledger.waiting or job_id in ledger.running:
            return RPCResult(OfferOutcome.ACCEPTED)
        limits = LIMITS.get(context)
        if limits is None:
            return RPCResult(OfferOutcome.FULL)
        if not ledger.waiting and len(ledger.running) < limits.max_running:
            # A free slot and nobody ahead of it: the document starts without waiting.
            LEDGER.set(
                context,
                replace(
                    ledger,
                    running=[*ledger.running, job_id],
                    outbox=[*ledger.outbox, Notice(job_id, DECISION_START)],
                ),
            )
            LEDGER_CHANGED.publish(context, job_id)
            return RPCResult(OfferOutcome.ACCEPTED)
        if len(ledger.waiting) >= limits.max_waiting:
            return RPCResult(OfferOutcome.FULL)
        LEDGER.set(context, replace(ledger, waiting=[*ledger.waiting, job_id]))
        LEDGER_CHANGED.publish(context, job_id)
        return RPCResult(OfferOutcome.ACCEPTED)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(LEDGER.lock(),))
    def record_document_finished(self, context: Context, job_id: str) -> RPCResult[bool]:
        """Free the running slot of a finished document. Safe to repeat."""
        ledger = read_ledger(context)
        if job_id not in ledger.running:
            return RPCResult(False)
        LEDGER.set(context, replace(ledger, running=[j for j in ledger.running if j != job_id]))
        LEDGER_CHANGED.publish(context, job_id)
        return RPCResult(True)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(LEDGER.lock(),))
    def close_account_intake(self, context: Context) -> RPCResult[bool]:
        """Close the current intake: nothing new starts, running documents finish, then the Flow ends."""
        ledger = read_ledger(context)
        if not ledger.closing:
            LEDGER.set(context, replace(ledger, closing=True))
            LEDGER_CHANGED.publish(context, "close")
        return RPCResult(True)

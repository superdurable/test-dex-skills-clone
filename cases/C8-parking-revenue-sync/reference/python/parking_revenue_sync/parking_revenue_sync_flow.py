"""ParkingRevenueSyncFlow: export parking takings to the treasury ledger every 6 hours."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    Attribute,
    AttributeMap,
    Channel,
    ChannelMap,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCInvokeOptions,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from parking_revenue_sync.parking_services import ParkingMeterService, TreasuryLedger


@dataclass(frozen=True)
class SyncAgreement:
    agreement_id: str
    export_count: int


@dataclass(frozen=True)
class ExportSlot:
    """One export occurrence; also the input of every Step after the start."""

    agreement_id: str
    export_number: int
    export_count: int


@dataclass(frozen=True)
class FailedExport:
    export_number: int
    reason: str


@dataclass(frozen=True)
class SyncStatus:
    exports_done: int
    failed_exports_awaiting_decision: list[FailedExport] = field(default_factory=list)


EXPORT_INTERVAL = timedelta(hours=6)
EXPORT_ATTEMPT_LIMIT = timedelta(hours=2, minutes=30)
# Covers three full attempts plus backoff, so a slow rejection still gets its third try.
EXPORT_RETRY_BUDGET = timedelta(hours=8)

# Exports booked or skipped so far.
EXPORTS_DONE = Attribute("exports-done", int)
# Failed exports waiting for the operator, keyed by export number.
FAILED_EXPORTS = AttributeMap("failed-exports", FailedExport)

EXPORT_NOW_REQUESTS = Channel("export-now", type(None))
SKIP_NEXT_EXPORT_REQUESTS = Channel("skip-next-export", type(None))
# Operator decisions for one failed export, keyed by export number.
RETRY_EXPORT_DECISIONS = ChannelMap("retry-failed-export", type(None))
SKIP_EXPORT_DECISIONS = ChannelMap("skip-failed-export", type(None))


def export_key(export_number: int) -> str:
    return str(export_number)


def is_last_export(slot: ExportSlot) -> bool:
    return slot.export_number == slot.export_count


def next_slot(slot: ExportSlot) -> ExportSlot:
    return replace(slot, export_number=slot.export_number + 1)


def read_exports_done(context: Context) -> int:
    try:
        return EXPORTS_DONE.get(context)
    except KeyError:
        return 0


def add_export_done(context: Context) -> None:
    EXPORTS_DONE.set(context, read_exports_done(context) + 1)


def exports_done_lock() -> StepOptions:
    return StepOptions(execute_lock_attributes=(EXPORTS_DONE.lock(),))


def failed_export_decision_options(export_number: int) -> RPCInvokeOptions:
    """Call-time lock and load of one failed export, so only one decision is accepted per failure."""
    key = export_key(export_number)
    return RPCInvokeOptions(
        lock_attribute_map_instances=(FAILED_EXPORTS.lock(key),),
        load_attribute_map_instances=(FAILED_EXPORTS.load(key),),
    )


def claim_failed_export(context: Context, export_number: int) -> bool:
    """Removes the export from the waiting set; returns False when it was not waiting."""
    key = export_key(export_number)
    try:
        waiting = FAILED_EXPORTS.get(context, key)
    except KeyError:
        waiting = None
    if waiting is None:
        return False
    FAILED_EXPORTS.delete(context, key)
    return True


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Validate the export count and start waiting for the first export."
class StartAgreement(Step[SyncAgreement]):
    def execute(self, context: Context, input: SyncAgreement) -> StepDecision:
        if input.export_count <= 0:
            return force_fail("the export count must be positive")
        return go_to(
            WaitForNextExport,
            ExportSlot(input.agreement_id, export_number=1, export_count=input.export_count),
        )


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait 6 hours or for an operator's run-now or skip, then start the export and the next wait together."
class WaitForNextExport(Step[ExportSlot]):
    def get_step_options(self) -> StepOptions:
        return exports_done_lock()

    def wait_for(self, context: Context, input: ExportSlot) -> Wait:
        return Wait.any_of(
            Timer.by_duration(EXPORT_INTERVAL),
            EXPORT_NOW_REQUESTS.for_one(),
            SKIP_NEXT_EXPORT_REQUESTS.for_one(),
        )

    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        if SKIP_NEXT_EXPORT_REQUESTS.results(context):
            add_export_done(context)
            if is_last_export(input):
                return graceful_complete()
            return go_to(WaitForNextExport, next_slot(input))
        if is_last_export(input):
            return go_to(BookExport, input)
        return go_to_many(
            StepMovement.of(BookExport, input),
            StepMovement.of(WaitForNextExport, next_slot(input)),
        )


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger once."
class BookExport(Step[ExportSlot]):
    def __init__(self, meters: ParkingMeterService, ledger: TreasuryLedger) -> None:
        self.meters = meters
        self.ledger = ledger

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=EXPORT_ATTEMPT_LIMIT,
            heartbeat_timeout=EXPORT_ATTEMPT_LIMIT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=30),
                backoff_coefficient=2.0,
                maximum_attempts=3,
                total_duration=EXPORT_RETRY_BUDGET,
            ),
        ).on_execute_failure_proceed_to(RecordExportFailure)

    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        amount_cents = self.meters.sum_takings_since_previous_export(
            input.agreement_id, input.export_number
        )
        # Stable across retries, operator retries, and Worker restarts.
        reference = f"{context.flow_id}-export-{input.export_number}"
        self.ledger.book_takings(reference, input.agreement_id, input.export_number, amount_cents)
        return go_to(RecordExportBooked, input)


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Count the booked export and complete the agreement after the last one."
class RecordExportBooked(Step[ExportSlot]):
    def get_step_options(self) -> StepOptions:
        return exports_done_lock()

    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        add_export_done(context)
        if is_last_export(input):
            return graceful_complete()
        return dead_end()


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Record which export the ledger rejected and why, for the on-call operator."
class RecordExportFailure(Step[ExportSlot]):
    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        recovery_error = context.recovery_error
        reason = (
            recovery_error.detail
            if recovery_error is not None
            else "the treasury ledger rejected the export"
        )
        FAILED_EXPORTS.set(
            context, export_key(input.export_number), FailedExport(input.export_number, reason)
        )
        return go_to(AwaitOperatorDecision, input)


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Wait for the operator to retry or skip this failed export."
class AwaitOperatorDecision(Step[ExportSlot]):
    def get_step_options(self) -> StepOptions:
        return exports_done_lock()

    def wait_for(self, context: Context, input: ExportSlot) -> Wait:
        key = export_key(input.export_number)
        return Wait.any_of(
            RETRY_EXPORT_DECISIONS.for_one(key),
            SKIP_EXPORT_DECISIONS.for_one(key),
        )

    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        # The decision RPC already removed this export from the waiting set.
        if RETRY_EXPORT_DECISIONS.results(context, export_key(input.export_number)):
            return go_to(BookExport, input)
        add_export_done(context)
        if is_last_export(input):
            return graceful_complete()
        return dead_end()


class ParkingRevenueSyncFlow(Flow[SyncAgreement]):
    def __init__(self, meters: ParkingMeterService, ledger: TreasuryLedger) -> None:
        self.start_agreement = StartAgreement()
        self.wait_for_next_export = WaitForNextExport()
        self.book_export = BookExport(meters, ledger)
        self.record_export_booked = RecordExportBooked()
        self.record_export_failure = RecordExportFailure()
        self.await_operator_decision = AwaitOperatorDecision()

    def get_steps(self) -> StepList[SyncAgreement]:
        return StepList.start_step(self.start_agreement).other_steps(
            self.wait_for_next_export,
            self.book_export,
            self.record_export_booked,
            self.record_export_failure,
            self.await_operator_decision,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            EXPORTS_DONE,
            FAILED_EXPORTS,
            EXPORT_NOW_REQUESTS,
            SKIP_NEXT_EXPORT_REQUESTS,
            RETRY_EXPORT_DECISIONS,
            SKIP_EXPORT_DECISIONS,
        )

    @rpc
    def export_now(self, context: Context) -> None:
        """Runs the next export now; the 6-hour rhythm restarts from it."""
        EXPORT_NOW_REQUESTS.publish(context, None)

    @rpc
    def skip_next_export(self, context: Context) -> None:
        """Skips the next export; it counts as that export and the rhythm restarts."""
        SKIP_NEXT_EXPORT_REQUESTS.publish(context, None)

    @rpc
    def retry_failed_export(self, context: Context, export_number: int) -> RPCResult[bool]:
        """Retries one failed export; returns False when it does not wait for a decision.

        Invoke it with ``failed_export_decision_options``: the instance lock makes the claim atomic.
        """
        if not claim_failed_export(context, export_number):
            return RPCResult(False)
        RETRY_EXPORT_DECISIONS.publish(context, export_key(export_number), None)
        return RPCResult(True)

    @rpc
    def skip_failed_export(self, context: Context, export_number: int) -> RPCResult[bool]:
        """Skips one failed export; returns False when it does not wait for a decision.

        Invoke it with ``failed_export_decision_options``: the instance lock makes the claim atomic.
        """
        if not claim_failed_export(context, export_number):
            return RPCResult(False)
        SKIP_EXPORT_DECISIONS.publish(context, export_key(export_number), None)
        return RPCResult(True)

    @rpc(load_attribute_maps=(FAILED_EXPORTS,))
    def get_sync_status(self, context: Context) -> RPCResult[SyncStatus]:
        """Reads how many exports are done and which failed exports wait for a decision."""
        waiting: list[FailedExport] = []
        for key in FAILED_EXPORTS.get_all_instance_keys(context):
            waiting.append(FAILED_EXPORTS.get(context, key))
        waiting.sort(key=lambda failed: failed.export_number)
        return RPCResult(SyncStatus(read_exports_done(context), waiting))

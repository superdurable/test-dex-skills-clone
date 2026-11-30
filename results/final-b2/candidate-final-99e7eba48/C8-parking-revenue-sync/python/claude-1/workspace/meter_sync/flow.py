"""Parking meter -> treasury ledger sync agreement, as one Dex Flow.

Shape: a chain of tick Steps (one per export slot). Each tick races a 6h Timer with
an operator command Channel. The tick starts the export as a parallel branch and the
next tick in the same decision, so a slow export never shifts the rhythm. A command
(export now / skip next) ends the tick early and the next tick starts a fresh 6h Timer.
An export whose booking fails 3 times goes to a manual-recovery Step that waits for a
per-export retry/skip decision.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Attribute, Channel, ChannelMap, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, go_to, go_to_many, graceful_complete, rpc,
)

from .services import ParkingTakings, TreasuryLedger

EXPORT_INTERVAL = timedelta(hours=6)
EXPORT_TIMEOUT = timedelta(hours=2)
MAX_ATTEMPTS = 3

CMD_EXPORT_NOW = "export_now"
CMD_SKIP_NEXT = "skip_next"
DECISION_RETRY = "retry"
DECISION_SKIP = "skip"


@dataclass(frozen=True)
class AgreementRequest:
    agreement_id: str
    total_exports: int


@dataclass(frozen=True)
class Tick:
    number: int


@dataclass(frozen=True)
class ExportJob:
    number: int


@dataclass(frozen=True)
class BookedExport:
    number: int
    amount_cents: int


@dataclass
class Progress:
    total: int = 0
    dispatched: int = 0  # exports whose slot has been reached (exported or skipped)
    booked: int = 0
    skipped: int = 0
    booked_cents: int = 0

    @property
    def done(self) -> int:
        return self.booked + self.skipped


@dataclass
class FailedExport:
    number: int
    reason: str
    decision: str | None = None  # None = waiting for the operator


@dataclass
class FailedExports:
    items: list[FailedExport] = field(default_factory=list)


PROGRESS = Attribute("export-progress", Progress)
FAILED = Attribute("failed-exports", FailedExports)
COMMANDS = Channel("operator-commands", str)
DECISIONS = ChannelMap("failed-export-decisions", str)


def _summary(progress: Progress) -> str:
    return f"{progress.booked} booked ({progress.booked_cents} cents), {progress.skipped} skipped"


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Open the agreement and start the first export countdown."
class OpenAgreement(Step[AgreementRequest]):
    def execute(self, context: Context, input: AgreementRequest) -> StepDecision:
        if input.total_exports < 1:
            raise ValueError("total_exports must be at least 1")
        PROGRESS.set(context, Progress(total=input.total_exports))
        FAILED.set(context, FailedExports())
        return go_to(AwaitExportSlot, Tick(1))


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait 6 hours or an operator command, then start this export and the next countdown."
class AwaitExportSlot(Step[Tick]):
    def wait_for(self, context: Context, input: Tick) -> Wait:
        return Wait.any_of(Timer.by_duration(EXPORT_INTERVAL), COMMANDS.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(PROGRESS.lock(),))

    def execute(self, context: Context, input: Tick) -> StepDecision:
        progress = PROGRESS.get(context)
        skip = (not context.has_timer_fired()) and COMMANDS.results(context)[0] == CMD_SKIP_NEXT
        progress.dispatched = input.number
        last = input.number >= progress.total
        if skip:
            progress.skipped += 1
            PROGRESS.set(context, progress)
            if last:
                if progress.done >= progress.total:
                    return graceful_complete(_summary(progress))
                return dead_end()
            return go_to(AwaitExportSlot, Tick(input.number + 1))
        PROGRESS.set(context, progress)
        if last:
            return go_to(ExportTakings, ExportJob(input.number))
        return go_to_many(
            StepMovement.of(ExportTakings, ExportJob(input.number)),
            StepMovement.of(AwaitExportSlot, Tick(input.number + 1)),
        )


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger once."
class ExportTakings(Step[ExportJob]):
    """Sum the takings and book them. Booking is idempotent through the reference."""

    def __init__(self, parking: ParkingTakings, ledger: TreasuryLedger) -> None:
        self._parking = parking
        self._ledger = ledger

    def get_step_options(self) -> StepOptions:
        # A call can stay silent up to the method timeout, so the heartbeat timeout matches it.
        # Retry budget: attempts x method timeout plus backoff headroom.
        return StepOptions(
            execute_method_timeout=EXPORT_TIMEOUT,
            heartbeat_timeout=EXPORT_TIMEOUT,
            execute_retry=RetryPolicy(
                maximum_attempts=MAX_ATTEMPTS,
                total_duration=EXPORT_TIMEOUT * MAX_ATTEMPTS + timedelta(hours=1),
            ),
        ).on_execute_failure_proceed_to(RecordFailedExport)

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        amount = self._parking.sum_takings_since_previous_export(input.number)
        reference = f"{context.flow_id}:export:{input.number}"
        self._ledger.book(reference, amount)
        return go_to(RecordBookedExport, BookedExport(input.number, amount))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Count the booked export and close the agreement when all exports are resolved."
class RecordBookedExport(Step[BookedExport]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(PROGRESS.lock(),))

    def execute(self, context: Context, input: BookedExport) -> StepDecision:
        progress = PROGRESS.get(context)
        progress.booked += 1
        progress.booked_cents += input.amount_cents
        PROGRESS.set(context, progress)
        if progress.done >= progress.total:
            return graceful_complete(_summary(progress))
        return dead_end()


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Record why the export failed so the on-call operator can see it."
class RecordFailedExport(Step[ExportJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(FAILED.lock(),))

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        failure = context.recovery_error
        reason = failure.detail if failure is not None else "unknown failure"
        failed = FAILED.get(context)
        failed.items = [f for f in failed.items if f.number != input.number]
        failed.items.append(FailedExport(input.number, reason))
        FAILED.set(context, failed)
        return go_to(AwaitFailedExportDecision, input)


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Wait for the operator to retry or skip this failed export, then apply the decision."
class AwaitFailedExportDecision(Step[ExportJob]):
    def wait_for(self, context: Context, input: ExportJob) -> Wait:
        return Wait.until(DECISIONS.for_one(str(input.number)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(FAILED.lock(), PROGRESS.lock()))

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        decision = DECISIONS.results(context, str(input.number))[0]
        failed = FAILED.get(context)
        failed.items = [f for f in failed.items if f.number != input.number]
        FAILED.set(context, failed)
        if decision == DECISION_RETRY:
            return go_to(ExportTakings, input)
        progress = PROGRESS.get(context)
        progress.skipped += 1
        PROGRESS.set(context, progress)
        if progress.done >= progress.total:
            return graceful_complete(_summary(progress))
        return dead_end()


class ParkingTreasurySyncFlow(Flow[AgreementRequest]):
    def __init__(self, parking: ParkingTakings, ledger: TreasuryLedger) -> None:
        self.open_agreement = OpenAgreement()
        self.await_export_slot = AwaitExportSlot()
        self.export_takings = ExportTakings(parking, ledger)
        self.record_booked_export = RecordBookedExport()
        self.record_failed_export = RecordFailedExport()
        self.await_failed_export_decision = AwaitFailedExportDecision()

    def get_steps(self) -> StepList[AgreementRequest]:
        return StepList.start_step(self.open_agreement).other_steps(
            self.await_export_slot,
            self.export_takings,
            self.record_booked_export,
            self.record_failed_export,
            self.await_failed_export_decision,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PROGRESS, FAILED, COMMANDS, DECISIONS)

    def _publish_command(self, context: Context, command: str) -> RPCResult[str]:
        progress = PROGRESS.get(context)
        if progress.dispatched >= progress.total:
            raise ValueError("all exports have already been started; there is no next export")
        if COMMANDS.size(context) > 0:
            raise ValueError("an operator command for the next export is already queued")
        COMMANDS.publish(context, command)
        return RPCResult(f"{command} accepted for export {progress.dispatched + 1}")

    @rpc(lock_attributes=(PROGRESS.lock(),), load_channels=(COMMANDS,))
    def request_export_now(self, context: Context) -> RPCResult[str]:
        return self._publish_command(context, CMD_EXPORT_NOW)

    @rpc(lock_attributes=(PROGRESS.lock(),), load_channels=(COMMANDS,))
    def request_skip_next_export(self, context: Context) -> RPCResult[str]:
        return self._publish_command(context, CMD_SKIP_NEXT)

    def _decide(self, context: Context, number: int, decision: str) -> RPCResult[str]:
        failed = FAILED.get(context)
        entry = next((f for f in failed.items if f.number == number), None)
        if entry is None:
            raise ValueError(f"export {number} is not a failed export")
        if entry.decision is not None:
            raise ValueError(f"export {number} was already decided: {entry.decision}")
        entry.decision = decision
        FAILED.set(context, failed)
        DECISIONS.publish(context, str(number), decision)
        return RPCResult(f"export {number}: {decision}")

    @rpc(lock_attributes=(FAILED.lock(),))
    def retry_failed_export(self, context: Context, number: int) -> RPCResult[str]:
        return self._decide(context, number, DECISION_RETRY)

    @rpc(lock_attributes=(FAILED.lock(),))
    def skip_failed_export(self, context: Context, number: int) -> RPCResult[str]:
        return self._decide(context, number, DECISION_SKIP)

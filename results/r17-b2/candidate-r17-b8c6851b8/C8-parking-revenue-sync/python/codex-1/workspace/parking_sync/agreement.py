from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from math import ceil

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from parking_sync.services import ParkingServices

EXPORT_INTERVAL = timedelta(hours=6)
BOOKING_STEP_TIMEOUT = timedelta(hours=2, seconds=30)


@dataclass(frozen=True)
class Export:
    number: int
    amount_cents: int | None = None
    recovery_round: int = 0


@dataclass(frozen=True)
class FailedExport:
    export: Export
    reason: str


@dataclass(frozen=True)
class AgreementState:
    total: int
    scheduled: int = 0
    booked: int = 0
    skipped: int = 0
    next_due: datetime | None = None
    failures: dict[str, FailedExport] = field(default_factory=dict)

    @property
    def done(self) -> int:
        return self.booked + self.skipped

    def due_at(self, started_at: datetime) -> datetime | None:
        if self.scheduled == self.total:
            return None
        # Dex exposes the start timestamp to Steps at whole-second precision.
        return self.next_due or (started_at.replace(microsecond=0) + EXPORT_INTERVAL)

    def advance(self, occurrence: datetime, *, skip: bool = False) -> "AgreementState":
        scheduled = self.scheduled + 1
        return replace(
            self,
            scheduled=scheduled,
            skipped=self.skipped + int(skip),
            next_due=occurrence + EXPORT_INTERVAL if scheduled < self.total else None,
        )


@dataclass(frozen=True)
class FailureDecision:
    number: int
    recovery_round: int | None = None


@dataclass(frozen=True)
class ActionResult:
    accepted: bool
    export_number: int | None = None
    reason: str | None = None


STATE = Attribute("agreement", AgreementState, writes_require_lock=True)


def booking_reference(agreement_id: str, number: int) -> str:
    agreement_digest = sha256(agreement_id.encode("utf-8")).hexdigest()
    return f"parking-takings:{agreement_digest}:{number}"


def read_state(context: Context) -> AgreementState:
    state = STATE.get(context)
    if state is None:
        raise RuntimeError("Agreement state is missing")
    return state


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait for the next deadline and dispatch its export."
class ScheduleExport(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        due = read_state(context).due_at(context.flow_started_at)
        if due is None:
            return Wait.skip_immediately()
        delay = max(0, ceil((due - datetime.now(UTC)).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=delay), condition_id="export-due"))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = read_state(context)
        due = state.due_at(context.flow_started_at)
        if due is None:
            return dead_end()

        updated = state.advance(due)
        STATE.set(context, updated)
        export = Export(updated.scheduled)
        if updated.next_due is None:
            return go_to(ReadTakings, export)
        return go_to_many(
            StepMovement.of(ReadTakings, export),
            StepMovement.of(ScheduleExport, None),
        )


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Read the meter takings for this numbered export period."
class ReadTakings(Step[Export]):
    def __init__(self, services: ParkingServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        amount = await self.services.takings(context.flow_id, input.number)
        return go_to(BookTakings, replace(input, amount_cents=amount))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Book the captured takings with the export's stable ledger reference."
class BookTakings(Step[Export]):
    def __init__(self, services: ParkingServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOOKING_STEP_TIMEOUT,
            heartbeat_timeout=BOOKING_STEP_TIMEOUT,
            execute_retry=RetryPolicy(
                maximum_attempts=3,
                total_duration=timedelta(hours=7),
            ),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        if input.amount_cents is None:
            raise RuntimeError("The export has no captured meter amount")
        await self.services.book(
            context.flow_id,
            input.number,
            booking_reference(context.flow_id, input.number),
            input.amount_cents,
        )
        return go_to(RecordBooking, input.number)


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Record the confirmed booking and complete the agreement when it is settled."
class RecordBooking(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: int) -> StepDecision:
        state = read_state(context)
        updated = replace(state, booked=state.booked + 1)
        STATE.set(context, updated)
        if updated.done == updated.total:
            return go_to(CompleteAgreement, None)
        return dead_end()


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Save the failed export and its error for an operator decision."
class RecordFailure(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Export) -> StepDecision:
        state = read_state(context)
        failure = context.recovery_error
        reason = failure.detail if failure is not None else "Export attempts exhausted"
        failures = dict(state.failures)
        failures[str(input.number)] = FailedExport(input, reason[:1000])
        STATE.set(context, replace(state, failures=failures))
        return dead_end()


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Complete the agreement after the last export is settled."
class CompleteAgreement(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(read_state(context))


class ParkingSyncAgreement(Flow[None]):
    def __init__(self, services: ParkingServices) -> None:
        self.schedule = ScheduleExport()
        self.read_takings = ReadTakings(services)
        self.book_takings = BookTakings(services)
        self.record_booking = RecordBooking()
        self.record_failure = RecordFailure()
        self.complete_agreement = CompleteAgreement()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.schedule).other_steps(
            self.read_takings,
            self.book_takings,
            self.record_booking,
            self.record_failure,
            self.complete_agreement,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=(STATE.lock(),))
    def run_next(self, context: Context) -> RPCResult[ActionResult]:
        return self._advance(context, skip=False)

    @rpc(lock_attributes=(STATE.lock(),))
    def skip_next(self, context: Context) -> RPCResult[ActionResult]:
        return self._advance(context, skip=True)

    def _advance(self, context: Context, *, skip: bool) -> RPCResult[ActionResult]:
        state = read_state(context)
        if state.scheduled == state.total:
            return RPCResult(ActionResult(False, reason="All exports have been scheduled"))

        updated = state.advance(datetime.now(UTC), skip=skip)
        STATE.set(context, updated)
        movements = []
        if updated.next_due is not None:
            movements.append(StepMovement.of(ScheduleExport, None))
        if skip:
            if updated.done == updated.total:
                movements.append(StepMovement.of(CompleteAgreement, None))
        else:
            movements.append(StepMovement.of(ReadTakings, Export(updated.scheduled)))

        return RPCResult(
            ActionResult(True, updated.scheduled), next_steps=tuple(movements)
        ).with_canceling_steps(ScheduleExport)

    @rpc(lock_attributes=(STATE.lock(),))
    def retry_failed(self, context: Context, input: FailureDecision) -> RPCResult[ActionResult]:
        return self._resolve(context, input, skip=False)

    @rpc(lock_attributes=(STATE.lock(),))
    def skip_failed(self, context: Context, input: FailureDecision) -> RPCResult[ActionResult]:
        return self._resolve(context, input, skip=True)

    def _resolve(
        self, context: Context, input: FailureDecision, *, skip: bool
    ) -> RPCResult[ActionResult]:
        state = read_state(context)
        key = str(input.number)
        failure = state.failures.get(key)
        if failure is None:
            return RPCResult(ActionResult(False, input.number, "Export is not awaiting a decision"))
        if (
            input.recovery_round is not None
            and failure.export.recovery_round != input.recovery_round
        ):
            return RPCResult(ActionResult(False, input.number, "This failure has since changed"))

        failures = dict(state.failures)
        del failures[key]
        updated = replace(state, failures=failures, skipped=state.skipped + int(skip))
        STATE.set(context, updated)

        result = ActionResult(True, input.number)
        if skip:
            if updated.done == updated.total:
                return RPCResult(result, next_steps=(StepMovement.of(CompleteAgreement, None),))
            return RPCResult(result)

        export = replace(failure.export, recovery_round=failure.export.recovery_round + 1)
        if export.amount_cents is None:
            return RPCResult(result, next_steps=(StepMovement.of(ReadTakings, export),))
        return RPCResult(result, next_steps=(StepMovement.of(BookTakings, export),))

from dataclasses import dataclass, field
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, dead_end, go_to, go_to_many, graceful_complete, rpc)


@dataclass(frozen=True)
class Agreement:
    exports: int


@dataclass(frozen=True)
class Export:
    number: int
    reference: str
    amount_cents: int


@dataclass(frozen=True)
class Record:
    number: int
    reference: str
    amount_cents: int
    status: str
    error: str = ""


@dataclass(frozen=True)
class State:
    total: int
    scheduled: int = 0
    done: int = 0
    command_pending: bool = False
    records: list[Record] = field(default_factory=list)


STATE = Attribute("agreement", State)
COMMANDS = Channel("schedule-command", str)
LOCK = (STATE.lock(),)


def meter_takings(number: int) -> int:
    """Fixed stand-in for a durable, non-overlapping period snapshot."""
    return 10000


def ledger_book(reference: str, amount_cents: int) -> None:
    """Fixed successful stand-in; the real ledger must deduplicate reference."""
    return None


def update_record(state: State, record: Record, *, done: int = 0) -> State:
    return State(state.total, state.scheduled, state.done + done,
                 state.command_pending,
                 [record if r.number == record.number else r for r in state.records])


def finish_or_wait(state: State) -> StepDecision:
    if state.scheduled == state.total and state.done == state.total:
        return graceful_complete(state)
    return dead_end()


# dex:group group-id:agreement group-label:"Agreement"
# dex:explanation text:"Record the fixed export count and begin the six-hour schedule."
class OpenAgreement(Step[Agreement]):
    def execute(self, context: Context, input: Agreement) -> StepDecision:
        if input.exports < 1 or input.exports > 10000:
            from dex import force_fail
            return force_fail("export count must be between 1 and 10000")
        STATE.set(context, State(input.exports))
        return go_to(AwaitExport, None)


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Race the next six-hour timer against an operator request."
class AwaitExport(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(COMMANDS.for_one(), Timer.by_duration(timedelta(hours=6), condition_id="next-export"))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        assert state is not None
        command = "export" if context.has_timer_fired() else COMMANDS.results(context)[0]
        number = state.scheduled + 1
        reference = f"{context.flow_id}:export:{number}"
        amount = 0 if command == "skip" else meter_takings(number)
        record = Record(number, reference, amount, "skipped" if command == "skip" else "working")
        state = State(state.total, number, state.done + (command == "skip"), False, [*state.records, record])
        STATE.set(context, state)
        movements = []
        if number < state.total:
            movements.append(StepMovement.of(AwaitExport, None))
        if command != "skip":
            movements.append(StepMovement.of(BookExport, Export(number, reference, amount)))
        if movements:
            return go_to_many(*movements)
        if state.scheduled == state.total and state.done == state.total:
            return graceful_complete(state)
        return dead_end()


# dex:group group-id:booking group-label:"Ledger booking"
# dex:explanation text:"Book with the same reference on every attempt."
class BookExport(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=2), heartbeat_timeout=timedelta(hours=2),
                           execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(hours=7))).on_execute_failure_proceed_to(RecordFailure)

    def execute(self, context: Context, input: Export) -> StepDecision:
        ledger_book(input.reference, input.amount_cents)
        return go_to(RecordBooking, input)


# dex:group group-id:booking group-label:"Ledger booking"
# dex:explanation text:"Record a successful booking and close when all exports are resolved."
class RecordBooking(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    def execute(self, context: Context, input: Export) -> StepDecision:
        state = STATE.get(context)
        assert state is not None
        state = update_record(state, Record(input.number, input.reference, input.amount_cents, "booked"), done=1)
        STATE.set(context, state)
        if state.scheduled == state.total and state.done == state.total:
            return graceful_complete(state)
        return dead_end()


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Expose the exhausted booking error for a separate operator decision."
class RecordFailure(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    def execute(self, context: Context, input: Export) -> StepDecision:
        state = STATE.get(context)
        assert state is not None
        error = context.recovery_error
        state = update_record(state, Record(input.number, input.reference, input.amount_cents, "failed", error.detail if error else "unknown booking error"))
        STATE.set(context, state)
        return dead_end()


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Close the agreement if the final unresolved export was skipped."
class CheckAgreement(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        assert state is not None
        if state.scheduled == state.total and state.done == state.total:
            return graceful_complete(state)
        return dead_end()


class ParkingAgreement(Flow[Agreement]):
    def __init__(self) -> None:
        self.open_agreement = OpenAgreement()
        self.await_export = AwaitExport()
        self.book_export = BookExport()
        self.record_booking = RecordBooking()
        self.record_failure = RecordFailure()
        self.check_agreement = CheckAgreement()

    def get_steps(self) -> StepList[Agreement]:
        return StepList.start_step(self.open_agreement).other_steps(self.await_export, self.book_export, self.record_booking, self.record_failure, self.check_agreement)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, COMMANDS)

    @rpc(lock_attributes=LOCK)
    def request_next_export(self, context: Context, command: str) -> RPCResult[str]:
        state = STATE.get(context)
        if command not in ("export", "skip") or state is None or state.scheduled >= state.total or state.command_pending:
            return RPCResult("rejected")
        STATE.set(context, State(state.total, state.scheduled, state.done, True, state.records))
        COMMANDS.publish(context, command)
        return RPCResult("accepted")

    @rpc(lock_attributes=LOCK)
    def resolve_failed_export(self, context: Context, decision: Record) -> RPCResult[str]:
        state = STATE.get(context)
        if state is None or decision.status not in ("retry", "skip"):
            return RPCResult("rejected")
        record = next ( (r for r in state.records if r.number == decision.number and r.status == "failed"), None)
        if record is None:
            return RPCResult("rejected")
        if decision.status == "retry":
            STATE.set(context, update_record(state, Record(record.number, record.reference, record.amount_cents, "working")))
            return RPCResult("accepted", next_steps=(StepMovement.of(BookExport, Export(record.number, record.reference, record.amount_cents)),))
        STATE.set(context, update_record(state, Record(record.number, record.reference, record.amount_cents, "skipped"), done=1))
        return RPCResult("accepted", next_steps=(StepMovement.of(CheckAgreement, None),))

    @rpc
    def get_state(self, context: Context) -> RPCResult[State | None]:
        return RPCResult(STATE.get(context))

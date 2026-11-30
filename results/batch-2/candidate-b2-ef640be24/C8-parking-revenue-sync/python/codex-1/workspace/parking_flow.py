from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, dead_end, force_fail, go_to, go_to_many, graceful_complete, rpc)


@dataclass(frozen=True)
class Agreement:
    exports: int

@dataclass(frozen=True)
class Slot:
    number: int
    total: int

@dataclass(frozen=True)
class Event:
    number: int
    kind: str
    detail: str = ""

@dataclass(frozen=True)
class Snapshot:
    total: int
    done: int
    failed: dict[str, str]
    status: str

TRIGGER = Channel("trigger-now", bool)
EVENTS = Channel("export-events", Event)
STATE = Attribute("agreement-state", Snapshot)


def meter_takings(export_number: int) -> int:
    """Fixed demonstration result, in cents; no service is called."""
    return 10000


def book_treasury(reference: str, amount_cents: int) -> None:
    """Fixed success. A real ledger must deduplicate the supplied reference."""
    return None


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Validate the agreement and start the schedule and result collector."
class StartAgreement(Step[Agreement]):
    def execute(self, context: Context, input: Agreement) -> StepDecision:
        if input.exports <= 0:
            return force_fail("exports must be positive")
        STATE.set(context, Snapshot(input.exports, 0, {}, "running"))
        return go_to_many(StepMovement.of(WaitSchedule, Slot(1, input.exports)),
                          StepMovement.of(CollectResults, None))


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Race the six-hour timer with an operator request and schedule the next export independently."
class WaitSchedule(Step[Slot]):
    def wait_for(self, context: Context, input: Slot) -> Wait:
        return Wait.any_of(Timer.by_duration(timedelta(hours=6)), TRIGGER.for_one())

    def execute(self, context: Context, input: Slot) -> StepDecision:
        messages = TRIGGER.results(context)
        skipped = bool(messages and messages[0])
        if skipped:
            EVENTS.publish(context, Event(input.number, "skipped"))
            if input.number == input.total:
                return dead_end()
            return go_to(WaitSchedule, Slot(input.number + 1, input.total))
        if input.number == input.total:
            return go_to(BookExport, input)
        return go_to_many(StepMovement.of(BookExport, input),
                          StepMovement.of(WaitSchedule, Slot(input.number + 1, input.total)))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Book an export with a stable reference; route exhausted attempts to recovery."
class BookExport(Step[Slot]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(hours=2),
                           execute_retry=RetryPolicy(maximum_attempts=3,
                               initial_interval=timedelta(seconds=1),
                               maximum_interval=timedelta(seconds=4), backoff_coefficient=2)).on_execute_failure_proceed_to(RecordFailure)

    def execute(self, context: Context, input: Slot) -> StepDecision:
        amount = meter_takings(input.number)
        book_treasury(f"{context.flow_id}:export:{input.number}", amount)
        EVENTS.publish(context, Event(input.number, "booked"))
        return dead_end()


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record the export and reason after its booking attempts are exhausted."
class RecordFailure(Step[Slot]):
    def execute(self, context: Context, input: Slot) -> StepDecision:
        failure = context.recovery_error
        EVENTS.publish(context, Event(input.number, "failed", failure.detail if failure else "unknown failure"))
        return dead_end()


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Collect outcomes and independently apply each operator decision."
class CollectResults(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(EVENTS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        event = EVENTS.results(context)[0]
        state = STATE.get(context)
        failed = dict(state.failed)
        key = str(event.number)
        done = state.done
        if event.kind == "failed":
            failed[key] = event.detail
        elif event.kind in ("booked", "skipped"):
            failed.pop(key, None)
            done += 1
        elif event.kind == "retry" and key in failed:
            failed.pop(key)
            STATE.set(context, Snapshot(state.total, done, failed, "running"))
            return go_to_many(StepMovement.of(BookExport, Slot(event.number, state.total)),
                              StepMovement.of(CollectResults, None))
        elif event.kind == "skip-failed" and key in failed:
            failed.pop(key)
            done += 1
        status = "completed" if done == state.total else "running"
        STATE.set(context, Snapshot(state.total, done, failed, status))
        if done == state.total:
            return graceful_complete()
        return go_to(CollectResults, None)


class ParkingAgreement(Flow[Agreement]):
    def __init__(self) -> None:
        self.start = StartAgreement()
        self.schedule = WaitSchedule()
        self.book = BookExport()
        self.failure = RecordFailure()
        self.collect = CollectResults()

    def get_steps(self) -> StepList[Agreement]:
        return StepList.start_step(self.start).other_steps(self.schedule, self.book, self.failure, self.collect)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TRIGGER, EVENTS, STATE)

    @rpc
    def export_now(self, context: Context) -> None:
        TRIGGER.publish(context, False)

    @rpc
    def skip_next_export(self, context: Context) -> None:
        TRIGGER.publish(context, True)

    @rpc
    def retry_failed_export(self, context: Context, number: int) -> RPCResult[bool]:
        state = STATE.get(context)
        if state is None or str(number) not in state.failed:
            return RPCResult(False)
        EVENTS.publish(context, Event(number, "retry"))
        return RPCResult(True)

    @rpc
    def skip_failed_export(self, context: Context, number: int) -> RPCResult[bool]:
        state = STATE.get(context)
        if state is None or str(number) not in state.failed:
            return RPCResult(False)
        EVENTS.publish(context, Event(number, "skip-failed"))
        return RPCResult(True)

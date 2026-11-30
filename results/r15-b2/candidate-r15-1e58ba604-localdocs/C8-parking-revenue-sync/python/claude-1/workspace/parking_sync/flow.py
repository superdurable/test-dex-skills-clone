"""Parking-meter -> treasury-ledger sync agreement, as one durable Dex Flow.

Shape (see README.md):
  ScheduleExport (loop: Timer | operator command) --go_to_many--> ScheduleExport, ExportBooking(n)
  ExportBooking(n) -> RecordBooked | (3 tries failed) -> RecordFailure -> AwaitDecision(n) -> ExportBooking | done
Exports run in their own Step branch, so a slow export never delays the schedule.
"""
from __future__ import annotations

import os
import time
from dataclasses import dataclass, field, replace
from datetime import timedelta

import httpx

from dex import (
    Attribute, Channel, ChannelMap, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, StartFlowOptions, Timer, Wait,
    dead_end, go_to, go_to_many, graceful_complete, rpc,
)

EXPORT_INTERVAL_SECONDS = 6 * 3600
BOOKING_TIMEOUT = timedelta(hours=2)


@dataclass(frozen=True)
class AgreementInput:
    agreement_id: str
    total_exports: int
    interval_seconds: int = EXPORT_INTERVAL_SECONDS


@dataclass(frozen=True)
class ScheduleInput:
    """Start input of the Flow; `anchor_epoch` 0 means 'the Flow start time'."""
    agreement_id: str
    total_exports: int
    interval_seconds: int = EXPORT_INTERVAL_SECONDS
    anchor_epoch: int = 0


@dataclass(frozen=True)
class ExportJob:
    export_number: int


@dataclass(frozen=True)
class BookedExport:
    export_number: int
    booking_id: str


@dataclass(frozen=True)
class FailedExport:
    export_number: int
    reason: str
    decision: str = ""  # "" = waiting for the operator, else "retry" / "skip" (being applied)


@dataclass(frozen=True)
class AgreementState:
    agreement_id: str
    total_exports: int
    interval_seconds: int
    next_export: int = 1          # next export number the schedule will produce
    done: int = 0                 # booked + skipped
    booked: int = 0
    skipped: int = 0
    failed: list[FailedExport] = field(default_factory=list)


@dataclass(frozen=True)
class Decision:
    export_number: int
    action: str  # "retry" | "skip"


STATE = Attribute("agreement-state", AgreementState)
COMMANDS = Channel("operator-commands", str)       # "now" | "skip"
RETRY = ChannelMap("retry-failed-export", bool)    # key = export number
SKIP = ChannelMap("skip-failed-export", bool)


def _url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _locked() -> tuple:
    return (STATE.lock(),)


def _finish(state: AgreementState, decision: StepDecision) -> StepDecision:
    return graceful_complete(f"done={state.done} booked={state.booked} skipped={state.skipped}") \
        if state.done >= state.total_exports else decision


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait for the 6-hour mark or an operator command, then start the next export."
class ScheduleExport(Step[ScheduleInput]):
    def wait_for(self, context: Context, input: ScheduleInput) -> Wait:
        anchor = input.anchor_epoch or int(context.flow_started_at.timestamp())
        remaining = max(1, anchor + input.interval_seconds - int(time.time()))
        return Wait.any_of(Timer.by_duration(timedelta(seconds=remaining)), COMMANDS.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_locked())

    def execute(self, context: Context, input: ScheduleInput) -> StepDecision:
        st = STATE.get(context)
        n = st.next_export
        anchor = input.anchor_epoch or int(context.flow_started_at.timestamp())
        if context.has_timer_fired():
            command, new_anchor = "scheduled", anchor + input.interval_seconds  # planned time: no drift
        else:
            command, new_anchor = COMMANDS.results(context)[0], int(time.time())  # rhythm restarts now
        if command == "skip":
            st = replace(st, next_export=n + 1, done=st.done + 1, skipped=st.skipped + 1)
        else:
            st = replace(st, next_export=n + 1)
        STATE.set(context, st)
        moves = []
        if n < st.total_exports:
            moves.append(StepMovement.of(self, replace(input, anchor_epoch=new_anchor)))
        if command != "skip":
            moves.append(StepMovement.of(ExportBooking, ExportJob(n)))
        if moves:
            return go_to_many(*moves)
        return _finish(st, dead_end())


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Sum the takings of one export and book them in the ledger under a stable reference."
class ExportBooking(Step[ExportJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=2, minutes=30),
            heartbeat_timeout=timedelta(hours=2, minutes=30),  # one silent booking call can take 2h
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1), backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5), maximum_attempts=3,
                total_duration=timedelta(hours=12),
            ),
        ).on_execute_failure_proceed_to(RecordFailure)

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        agreement = STATE.get(context).agreement_id
        n = input.export_number
        with httpx.Client(timeout=BOOKING_TIMEOUT.total_seconds() + 60) as http:
            r = http.get(f"{_url()}/meters/takings",
                         params={"agreement_id": agreement, "export_number": n})
            r.raise_for_status()
            amount = int(r.json()["amount_cents"])
            b = http.post(f"{_url()}/ledger/bookings", json={
                # same reference on every attempt/retry -> booked exactly once
                "reference": f"{agreement}-export-{n}",
                "agreement_id": agreement, "export_number": n, "amount_cents": amount,
            })
            if b.status_code != 200:
                try:
                    msg = b.json().get("error", b.text)
                except Exception:
                    msg = b.text
                raise RuntimeError(f"ledger HTTP {b.status_code}: {msg}")
            return go_to(RecordBooked, BookedExport(n, b.json()["booking_id"]))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Count a booked export."
class RecordBooked(Step[BookedExport]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_locked())

    def execute(self, context: Context, input: BookedExport) -> StepDecision:
        st = STATE.get(context)
        st = replace(st, done=st.done + 1, booked=st.booked + 1)
        STATE.set(context, st)
        return _finish(st, dead_end())


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Publish which export failed and why, for the on-call operator."
class RecordFailure(Step[ExportJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_locked())

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        err = context.recovery_error
        reason = (err.detail if err is not None else "") or "export failed"
        st = STATE.get(context)
        failed = [f for f in st.failed if f.export_number != input.export_number]
        failed.append(FailedExport(input.export_number, reason))
        STATE.set(context, replace(st, failed=sorted(failed, key=lambda f: f.export_number)))
        return go_to(AwaitDecision, input)


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Wait for the operator to retry or skip this failed export."
class AwaitDecision(Step[ExportJob]):
    def wait_for(self, context: Context, input: ExportJob) -> Wait:
        key = str(input.export_number)
        return Wait.any_of(RETRY.for_one(key), SKIP.for_one(key))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_locked())

    def execute(self, context: Context, input: ExportJob) -> StepDecision:
        key = str(input.export_number)
        st = STATE.get(context)
        rest = [f for f in st.failed if f.export_number != input.export_number]
        if RETRY.results(context, key):
            STATE.set(context, replace(st, failed=rest))
            return go_to(ExportBooking, input)
        st = replace(st, failed=rest, done=st.done + 1, skipped=st.skipped + 1)
        STATE.set(context, st)
        return _finish(st, dead_end())


class ParkingSyncAgreement(Flow[ScheduleInput]):
    def __init__(self) -> None:
        self.schedule_export = ScheduleExport()
        self.export_booking = ExportBooking()
        self.record_booked = RecordBooked()
        self.record_failure = RecordFailure()
        self.await_decision = AwaitDecision()

    def get_steps(self) -> StepList[ScheduleInput]:
        return StepList.start_step(self.schedule_export).other_steps(
            self.export_booking, self.record_booked, self.record_failure, self.await_decision)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, COMMANDS, RETRY, SKIP)

    @rpc(timeout=timedelta(seconds=10))
    def request_export_now(self, context: Context) -> RPCResult[str]:
        """Operator: the next export happens now (counts as that export; rhythm restarts)."""
        return self._command(context, "now")

    @rpc(timeout=timedelta(seconds=10))
    def request_skip_next(self, context: Context) -> RPCResult[str]:
        """Operator: skip the next export (counts as that export; rhythm restarts)."""
        return self._command(context, "skip")

    def _command(self, context: Context, command: str) -> RPCResult[str]:
        st = STATE.get(context)
        pending = COMMANDS.size(context)
        if st.next_export + pending > st.total_exports:
            return RPCResult("rejected: no export left to schedule")
        COMMANDS.publish(context, command)
        return RPCResult("accepted")

    @rpc(timeout=timedelta(seconds=10), lock_attributes=[STATE.lock()])
    def decide_failed_export(self, context: Context, decision: Decision) -> RPCResult[str]:
        """Operator: retry or skip one failed export; each failed export is decided separately."""
        if decision.action not in ("retry", "skip"):
            return RPCResult("rejected: action must be retry or skip")
        st = STATE.get(context)
        for f in st.failed:
            if f.export_number == decision.export_number:
                if f.decision:
                    return RPCResult(f"rejected: already decided ({f.decision})")
                key = str(decision.export_number)
                (RETRY if decision.action == "retry" else SKIP).publish(context, key, True)
                failed = [replace(x, decision=decision.action) if x is f else x for x in st.failed]
                STATE.set(context, replace(st, failed=failed))
                return RPCResult("accepted")
        return RPCResult("rejected: export is not waiting for a decision")


AGREEMENT_FLOW = ParkingSyncAgreement()


def initial_options(inp: AgreementInput) -> StartFlowOptions:
    return StartFlowOptions().with_attribute(
        STATE, AgreementState(inp.agreement_id, inp.total_exports, inp.interval_seconds))

"""Parking takings -> treasury ledger sync agreement.

Shape: a scheduler loop (Schedule) races a 6h Timer against operator
"now"/"skip" requests. Each due export is handed to its own Book branch, so a
slow export never delays the scheduler's rhythm. A Book branch that fails
after 3 tries goes to an operator decision (retry/skip) per export.
All shared bookkeeping lives in one Attribute (SYNC_STATE) behind one lock;
external calls happen only in unlocked Steps.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field, replace
from datetime import timedelta

import httpx

from dex import (
    AsyncContext, Attribute, Channel, ChannelMap, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait, dead_end, go_to, go_to_many, graceful_complete, rpc,
)

DEFAULT_INTERVAL_SECONDS = 6 * 3600
BOOK_TIMEOUT = timedelta(hours=2)
TAKINGS_TIMEOUT = timedelta(minutes=1)

AWAITING = "awaiting_decision"
RETRYING = "retry_requested"
SKIPPING = "skip_requested"


@dataclass(frozen=True)
class AgreementInput:
    agreement_id: str
    total_exports: int
    interval_seconds: int = DEFAULT_INTERVAL_SECONDS


@dataclass(frozen=True)
class FailedExport:
    export_number: int
    error: str
    status: str = AWAITING  # awaiting_decision | retry_requested | skip_requested


@dataclass(frozen=True)
class SyncState:
    agreement_id: str = ""
    total_exports: int = 0
    interval_seconds: int = DEFAULT_INTERVAL_SECONDS
    next_export: int = 1          # next export number the scheduler will issue
    exports_done: int = 0         # booked + skipped
    booked: int = 0
    skipped: int = 0
    in_flight: list[int] = field(default_factory=list)
    failed: list[FailedExport] = field(default_factory=list)
    scheduler_finished: bool = False
    last_booking_id: str = ""
    finished: bool = False


@dataclass(frozen=True)
class ExportRef:
    export_number: int


@dataclass(frozen=True)
class Outcome:
    export_number: int
    booking_id: str = ""   # empty = skipped


SYNC_STATE = Attribute("sync-state", SyncState)
TRIGGER = Channel("export-trigger", str)  # "now" | "skip"
RETRY_DECISION = ChannelMap("retry-decision", bool)
SKIP_DECISION = ChannelMap("skip-decision", bool)


def _finish_or_wait(context: Context, state: SyncState) -> StepDecision:
    if state.scheduler_finished and not state.in_flight and not state.failed:
        SYNC_STATE.set(context, replace(state, finished=True))
        return graceful_complete(
            f"{state.exports_done} exports done: {state.booked} booked, {state.skipped} skipped"
        )
    SYNC_STATE.set(context, state)
    return dead_end()


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait for the 6-hour Timer or an operator request, then issue the next export number."
class Schedule(Step[AgreementInput]):
    def wait_for(self, context: Context, input: AgreementInput) -> Wait:
        state = SYNC_STATE.get(context)
        return Wait.any_of(
            Timer.by_duration(timedelta(seconds=state.interval_seconds)),
            TRIGGER.for_one(),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SYNC_STATE.lock(),))

    def execute(self, context: Context, input: AgreementInput) -> StepDecision:
        state = SYNC_STATE.get(context)
        action = "export"
        if not context.has_timer_fired():
            msgs = TRIGGER.results(context)
            if msgs and msgs[0] == "skip":
                action = "skip"
        n = state.next_export
        last = n >= state.total_exports
        new = replace(state, next_export=n + 1, scheduler_finished=last)
        if action == "skip":
            new = replace(new, exports_done=new.exports_done + 1, skipped=new.skipped + 1)
        else:
            new = replace(new, in_flight=[*new.in_flight, n])
        SYNC_STATE.set(context, new)
        if action == "skip":
            if last:
                return _finish_or_wait(context, new)
            return go_to(Schedule, input)
        if last:
            return go_to(BookExport, ExportRef(n))
        return go_to_many(
            StepMovement.of(Schedule, input),
            StepMovement.of(BookExport, ExportRef(n)),
        )


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Sum the takings of one export and book them in the ledger under a stable reference."
class BookExport(Step[ExportRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOOK_TIMEOUT + TAKINGS_TIMEOUT + timedelta(minutes=10),
            heartbeat_timeout=BOOK_TIMEOUT + TAKINGS_TIMEOUT + timedelta(minutes=15),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(hours=8)),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ExportRef
    ) -> StepDecision:
        base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
        state_agreement, n = _agreement_id(context), input.export_number
        async with httpx.AsyncClient(base_url=base) as http:
            r = await http.get(
                "/meters/takings",
                params={"agreement_id": state_agreement, "export_number": n},
                timeout=TAKINGS_TIMEOUT.total_seconds(),
            )
            r.raise_for_status()
            amount = int(r.json()["amount_cents"])
            # Stable across retries, overlapping attempts, and Worker moves.
            reference = f"{state_agreement}-export-{n}"
            b = await http.post(
                "/ledger/bookings",
                json={
                    "reference": reference,
                    "agreement_id": state_agreement,
                    "export_number": n,
                    "amount_cents": amount,
                },
                timeout=BOOK_TIMEOUT.total_seconds(),
            )
            if b.status_code != 200:
                try:
                    detail = b.json().get("error", b.text)
                except Exception:
                    detail = b.text
                raise RuntimeError(f"ledger returned {b.status_code}: {detail}")
            booking_id = b.json()["booking_id"]
        return go_to(RecordOutcome, Outcome(n, booking_id))


def _agreement_id(context: Context) -> str:
    # The Flow ID is the agreement ID.
    return context.flow_id


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Record a booked or skipped export; complete the agreement when nothing is left."
class RecordOutcome(Step[Outcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SYNC_STATE.lock(),))

    def execute(self, context: Context, input: Outcome) -> StepDecision:
        s = SYNC_STATE.get(context)
        n = input.export_number
        booked = bool(input.booking_id)
        s = replace(
            s,
            in_flight=[x for x in s.in_flight if x != n],
            failed=[f for f in s.failed if f.export_number != n],
            exports_done=s.exports_done + 1,
            booked=s.booked + (1 if booked else 0),
            skipped=s.skipped + (0 if booked else 1),
            last_booking_id=input.booking_id or s.last_booking_id,
        )
        return _finish_or_wait(context, s)


# dex:group group-id:recovery group-label:"Failed export"
# dex:explanation text:"Show the failed export and why it failed to the on-call operator."
class RecordFailure(Step[ExportRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SYNC_STATE.lock(),))

    def execute(self, context: Context, input: ExportRef) -> StepDecision:
        err = context.recovery_error
        detail = err.detail if err is not None else "unknown failure"
        s = SYNC_STATE.get(context)
        n = input.export_number
        failed = [f for f in s.failed if f.export_number != n]
        failed.append(FailedExport(n, detail, AWAITING))
        failed.sort(key=lambda f: f.export_number)
        s = replace(s, in_flight=[x for x in s.in_flight if x != n], failed=failed)
        SYNC_STATE.set(context, s)
        return go_to(AwaitDecision, input)


# dex:group group-id:recovery group-label:"Failed export"
# dex:explanation text:"Wait for the operator to retry or skip this one failed export."
class AwaitDecision(Step[ExportRef]):
    def wait_for(self, context: Context, input: ExportRef) -> Wait:
        key = str(input.export_number)
        return Wait.any_of(RETRY_DECISION.for_one(key), SKIP_DECISION.for_one(key))

    def execute(self, context: Context, input: ExportRef) -> StepDecision:
        n = input.export_number
        key = str(n)
        if RETRY_DECISION.results(context, key):
            return go_to(RetryMark, input)
        return go_to(RecordOutcome, Outcome(n, ""))


# dex:group group-id:recovery group-label:"Failed export"
# dex:explanation text:"Move a retried export back to in-flight and book it again."
class RetryMark(Step[ExportRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(SYNC_STATE.lock(),))

    def execute(self, context: Context, input: ExportRef) -> StepDecision:
        s = SYNC_STATE.get(context)
        n = input.export_number
        s = replace(
            s,
            failed=[f for f in s.failed if f.export_number != n],
            in_flight=[*s.in_flight, n],
        )
        SYNC_STATE.set(context, s)
        return go_to(BookExport, input)


class ParkingLedgerSyncFlow(Flow[AgreementInput]):
    def __init__(self) -> None:
        self.schedule = Schedule()
        self.book = BookExport()
        self.record = RecordOutcome()
        self.record_failure = RecordFailure()
        self.await_decision = AwaitDecision()
        self.retry_mark = RetryMark()

    def get_steps(self) -> StepList[AgreementInput]:
        return StepList.start_step(self.schedule).other_steps(
            self.book, self.record, self.record_failure, self.await_decision, self.retry_mark
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SYNC_STATE, TRIGGER, RETRY_DECISION, SKIP_DECISION)

    # --- operator actions (short, serialized by the state lock) ---------------
    @rpc(timeout=timedelta(seconds=30), lock_attributes=(SYNC_STATE.lock(),))
    def export_now(self, context: Context) -> RPCResult[str]:
        return self._trigger(context, "now")

    @rpc(timeout=timedelta(seconds=30), lock_attributes=(SYNC_STATE.lock(),))
    def skip_next_export(self, context: Context) -> RPCResult[str]:
        return self._trigger(context, "skip")

    def _trigger(self, context: Context, kind: str) -> RPCResult[str]:
        s = SYNC_STATE.get(context)
        if s.scheduler_finished:
            raise ValueError("all exports have already been issued")
        TRIGGER.publish(context, kind)
        return RPCResult(f"accepted {kind} for export {s.next_export}")

    @rpc(timeout=timedelta(seconds=30), lock_attributes=(SYNC_STATE.lock(),))
    def retry_failed_export(self, context: Context, export_number: int) -> RPCResult[str]:
        return self._decide(context, export_number, RETRYING)

    @rpc(timeout=timedelta(seconds=30), lock_attributes=(SYNC_STATE.lock(),))
    def skip_failed_export(self, context: Context, export_number: int) -> RPCResult[str]:
        return self._decide(context, export_number, SKIPPING)

    def _decide(self, context: Context, n: int, decision: str) -> RPCResult[str]:
        s = SYNC_STATE.get(context)
        entry = next((f for f in s.failed if f.export_number == n), None)
        if entry is None:
            raise ValueError(f"export {n} is not a failed export")
        if entry.status != AWAITING:
            raise ValueError(f"export {n} already has a decision: {entry.status}")
        SYNC_STATE.set(
            context,
            replace(s, failed=[replace(f, status=decision) if f.export_number == n else f for f in s.failed]),
        )
        if decision == RETRYING:
            RETRY_DECISION.publish(context, str(n), True)
        else:
            SKIP_DECISION.publish(context, str(n), True)
        return RPCResult(f"{decision} for export {n}")

"""Durable parking meter exports to the city treasury."""
import asyncio
import math
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import Literal

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    ChannelMap,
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
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

INTERVAL = timedelta(hours=6)
LEDGER_TIMEOUT = timedelta(hours=2)
BOOKING_ATTEMPTS = 3


@dataclass(frozen=True)
class Agreement:
    agreement_id: str
    export_count: int


@dataclass(frozen=True)
class Export:
    agreement_id: str
    number: int
    batch: int = 1
    amount_cents: int | None = None

    @property
    def reference(self) -> str:
        return f"{agreement_flow_id(self.agreement_id)}-{self.number}"


@dataclass(frozen=True)
class Failure:
    export: Export
    reason: str


@dataclass(frozen=True)
class ScheduleAction:
    number: int
    action: Literal["run", "skip"]


@dataclass(frozen=True)
class FailureAction:
    number: int
    batch: int
    action: Literal["retry", "skip"]


@dataclass(frozen=True)
class ActionResult:
    accepted: bool
    message: str


@dataclass(frozen=True)
class AcceptedScheduleAction:
    action: Literal["run", "skip"]
    at: datetime


@dataclass(frozen=True)
class Slot:
    number: int
    due_at: datetime


@dataclass(frozen=True)
class AgreementState:
    agreement: Agreement
    started_at: datetime
    next_due_at: datetime | None
    dispatched: int = 0
    booked: int = 0
    skipped: int = 0
    failed: dict[str, Failure] = field(default_factory=dict)
    next_action: AcceptedScheduleAction | None = None

    @property
    def done(self) -> int:
        return self.booked + self.skipped


STATE = Attribute("agreement-state", AgreementState)
SCHEDULE_WAKE = ChannelMap("schedule-wake", bool)
ALL_RESOLVED = Channel("all-resolved", bool)


def agreement_flow_id(agreement_id: str) -> str:
    return "parking-" + sha256(agreement_id.encode("utf-8")).hexdigest()


def publish_if_complete(context: Context, state: AgreementState) -> None:
    if state.done == state.agreement.export_count:
        ALL_RESOLVED.publish(context, True)


def service_json(response: httpx.Response) -> dict:
    if response.is_error:
        try:
            detail = response.json()["error"]
        except (ValueError, KeyError, TypeError):
            detail = response.reason_phrase
        raise RuntimeError(
            f"{response.request.method} {response.request.url.path} "
            f"returned HTTP {response.status_code}: {detail}"
        )
    response.raise_for_status()
    return response.json()


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Start the agreement and set its first export deadline."
class StartAgreement(Step[Agreement]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Agreement) -> StepDecision:
        if not input.agreement_id.strip() or input.export_count < 1:
            return force_fail("An agreement ID and a positive export count are required.")
        started_at = context.flow_started_at
        first_due_at = started_at + INTERVAL
        STATE.set(context, AgreementState(input, started_at, first_due_at))
        return go_to_many(
            StepMovement.of(ScheduleExport, Slot(1, first_due_at)),
            StepMovement.of(FinishAgreement, None),
        )


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Dispatch one numbered export when its timer or operator action arrives."
class ScheduleExport(Step[Slot]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: Slot) -> Wait:
        seconds_left = (input.due_at - datetime.now(timezone.utc)).total_seconds()
        delay = timedelta(seconds=max(0, math.ceil(seconds_left)))
        return Wait.any_of(
            Timer.by_duration(delay, condition_id="export-due"),
            SCHEDULE_WAKE.for_one(str(input.number)),
        )

    def execute(self, context: Context, input: Slot) -> StepDecision:
        state = STATE.get(context)
        action = state.next_action
        # An accepted action owns this slot even if the timer wakes us first.
        anchor = action.at if action else input.due_at
        next_due_at = anchor + INTERVAL
        skip = action is not None and action.action == "skip"
        final_slot = input.number == state.agreement.export_count
        state = replace(
            state,
            dispatched=input.number,
            next_due_at=None if final_slot else next_due_at,
            next_action=None,
            skipped=state.skipped + int(skip),
        )
        STATE.set(context, state)
        publish_if_complete(context, state)
        export = Export(state.agreement.agreement_id, input.number)
        if final_slot and skip:
            return dead_end()
        if final_slot:
            return go_to(ReadTakings, export)
        next_slot = Slot(input.number + 1, next_due_at)
        if skip:
            return go_to(ScheduleExport, next_slot)
        return go_to_many(
            StepMovement.of(ScheduleExport, next_slot),
            StepMovement.of(ReadTakings, export),
        )


# dex:group group-id:booking group-label:"Book takings"
# dex:explanation text:"Read the meter system's amount for this numbered period and persist it for booking."
class ReadTakings(Step[Export]):
    def __init__(self, services: httpx.AsyncClient | None):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=2)),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        response = await self.services.get(
            "/meters/takings",
            params={"agreement_id": input.agreement_id, "export_number": input.number},
            timeout=15,
        )
        amount = service_json(response)["amount_cents"]
        if type(amount) is not int:
            raise ValueError("The meter service returned a non-integer amount_cents.")
        return go_to(BookTakings, replace(input, amount_cents=amount))


@dataclass(frozen=True)
class Booking:
    export: Export
    booking_id: str


# dex:group group-id:booking group-label:"Book takings"
# dex:explanation text:"Book the fixed amount with the same ledger reference on every attempt."
class BookTakings(Step[Export]):
    def __init__(self, services: httpx.AsyncClient | None):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=LEDGER_TIMEOUT + timedelta(minutes=1),
            heartbeat_timeout=LEDGER_TIMEOUT + timedelta(minutes=1),
            execute_retry=RetryPolicy(
                maximum_attempts=BOOKING_ATTEMPTS,
                total_duration=timedelta(hours=7),
            ),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        async with asyncio.timeout(LEDGER_TIMEOUT.total_seconds()):
            response = await self.services.post(
                "/ledger/bookings",
                json={
                    "reference": input.reference,
                    "agreement_id": input.agreement_id,
                    "export_number": input.number,
                    "amount_cents": input.amount_cents,
                },
                timeout=None,
            )
        booking_id = service_json(response)["booking_id"]
        return go_to(RecordBooking, Booking(input, booking_id))


# dex:group group-id:booking group-label:"Book takings"
# dex:explanation text:"Count the acknowledged booking toward completion."
class RecordBooking(Step[Booking]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Booking) -> StepDecision:
        state = STATE.get(context)
        state = replace(state, booked=state.booked + 1)
        STATE.set(context, state)
        publish_if_complete(context, state)
        return dead_end()


# dex:group group-id:booking group-label:"Book takings"
# dex:explanation text:"Record the failed export and reason for an operator decision."
class RecordFailure(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Export) -> StepDecision:
        state = STATE.get(context)
        error = context.recovery_error
        reason = error.detail or error.error_type
        failed = {**state.failed, str(input.number): Failure(input, reason)}
        STATE.set(context, replace(state, failed=failed))
        return dead_end()


# dex:group group-id:finish group-label:"Finish agreement"
# dex:explanation text:"Keep the agreement open until every numbered export has been resolved."
class FinishAgreement(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(ALL_RESOLVED.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(STATE.get(context))


class ParkingSync(Flow[Agreement]):
    def __init__(self, services: httpx.AsyncClient | None = None):
        self.start = StartAgreement()
        self.schedule = ScheduleExport()
        self.read_takings = ReadTakings(services)
        self.book_takings = BookTakings(services)
        self.record_booking = RecordBooking()
        self.record_failure = RecordFailure()
        self.finish = FinishAgreement()

    def get_steps(self) -> StepList[Agreement]:
        return StepList.start_step(self.start).other_steps(
            self.schedule,
            self.read_takings,
            self.book_takings,
            self.record_booking,
            self.record_failure,
            self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, SCHEDULE_WAKE, ALL_RESOLVED)

    @rpc(lock_attributes=(STATE.lock(),))
    def act_on_next(self, context: Context, input: ScheduleAction) -> RPCResult[ActionResult]:
        try:
            state = STATE.get(context)
        except KeyError:
            return RPCResult(ActionResult(False, "The agreement is still starting."))
        now = datetime.now(timezone.utc)
        if state.next_due_at is None:
            return RPCResult(ActionResult(False, "All export slots have been dispatched."))
        if input.number != state.dispatched + 1 or now >= state.next_due_at:
            return RPCResult(ActionResult(False, "That slot is no longer open for a manual action."))
        if state.next_action is not None:
            return RPCResult(ActionResult(False, "That slot already has an accepted action."))

        STATE.set(context, replace(state, next_action=AcceptedScheduleAction(input.action, now)))
        SCHEDULE_WAKE.publish(context, str(input.number), True)
        return RPCResult(ActionResult(True, f"Accepted {input.action} for export {input.number}."))

    @rpc(lock_attributes=(STATE.lock(),))
    def resolve_failed(self, context: Context, input: FailureAction) -> RPCResult[ActionResult]:
        key = str(input.number)
        try:
            state = STATE.get(context)
        except KeyError:
            return RPCResult(ActionResult(False, "The agreement is still starting."))
        failure = state.failed.get(key)
        if failure is None or failure.export.batch != input.batch:
            return RPCResult(ActionResult(False, "That failure is no longer waiting for a decision."))

        failed = dict(state.failed)
        del failed[key]
        reply = ActionResult(True, f"Accepted {input.action} for failed export {input.number}.")
        if input.action == "skip":
            state = replace(state, failed=failed, skipped=state.skipped + 1)
            STATE.set(context, state)
            publish_if_complete(context, state)
            return RPCResult(reply)

        STATE.set(context, replace(state, failed=failed))
        export = replace(failure.export, batch=failure.export.batch + 1)
        if export.amount_cents is None:
            return RPCResult(reply, next_steps=(StepMovement.of(ReadTakings, export),))
        return RPCResult(reply, next_steps=(StepMovement.of(BookTakings, export),))

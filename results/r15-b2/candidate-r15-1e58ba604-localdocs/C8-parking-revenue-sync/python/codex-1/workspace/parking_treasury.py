"""Durable parking meter export agreement."""

import asyncio
import json
import math
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256

import httpx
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

INTERVAL = timedelta(hours=6)
LEDGER_TIMEOUT = 2 * 60 * 60 + 5


@dataclass(frozen=True)
class StartAgreement:
    total_exports: int


@dataclass(frozen=True)
class Export:
    number: int
    amount_cents: int | None = None


@dataclass(frozen=True)
class FailedExport:
    export: Export
    reference: str
    reason: str
    stage: str


@dataclass(frozen=True)
class AgreementState:
    total_exports: int
    next_export_at: datetime | None
    issued: int = 0
    booked: int = 0
    skipped: int = 0
    failures: dict[str, FailedExport] = field(default_factory=dict)

    @property
    def done(self) -> int:
        return self.booked + self.skipped

    def advance(self, anchor: datetime) -> "AgreementState":
        issued = self.issued + 1
        next_at = anchor + INTERVAL if issued < self.total_exports else None
        return replace(self, issued=issued, next_export_at=next_at)


STATE = Attribute("agreement-state", AgreementState)
STATE_LOCKS = (STATE.lock(),)


@dataclass(frozen=True)
class FailureDecision:
    export_number: int
    action: str


@dataclass(frozen=True)
class ActionResult:
    accepted: bool
    message: str
    export_number: int | None = None


def agreement_state(context: Context) -> AgreementState:
    state = STATE.get(context)
    if state is None:
        raise RuntimeError("Agreement has not initialized")
    return state


def booking_reference(agreement_id: str, export_number: int) -> str:
    identity = json.dumps([agreement_id, export_number], ensure_ascii=True)
    return f"parking-{sha256(identity.encode()).hexdigest()}"


class ServiceError(Exception):
    pass


async def service_call(
    base_url: str,
    method: str,
    path: str,
    timeout: int,
    *,
    params: dict[str, str | int] | None = None,
    body: dict[str, str | int] | None = None,
) -> dict[str, object]:
    try:
        async with asyncio.timeout(timeout):
            async with httpx.AsyncClient(
                base_url=base_url, timeout=timeout, trust_env=False
            ) as client:
                response = await client.request(method, path, params=params, json=body)
    except (httpx.RequestError, TimeoutError) as error:
        raise ServiceError(f"{path}: {type(error).__name__}: {error}") from error

    try:
        payload = response.json()
    except ValueError:
        payload = None
    if not response.is_success:
        reason = payload.get("error") if isinstance(payload, dict) else None
        detail = str(reason or response.reason_phrase)[:500]
        raise ServiceError(f"{path} HTTP {response.status_code}: {detail}")
    if not isinstance(payload, dict):
        raise ServiceError(f"{path}: expected a JSON object")
    return payload


# dex:group group-id:schedule group-label:"Schedule exports"
# dex:explanation text:"Set the first export deadline from the agreement start time."
class InitializeAgreement(Step[StartAgreement]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCKS)

    def execute(self, context: Context, input: StartAgreement) -> StepDecision:
        if input.total_exports < 1:
            raise ValueError("total_exports must be positive")
        first_export_at = context.flow_started_at + INTERVAL
        STATE.set(context, AgreementState(input.total_exports, first_export_at))
        return go_to(WaitForExport, first_export_at)


# dex:group group-id:schedule group-label:"Schedule exports"
# dex:explanation text:"Issue the due export and arm the next deadline independently."
class WaitForExport(Step[datetime]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCKS)

    def wait_for(self, context: Context, input: datetime) -> Wait:
        seconds = max(0, math.ceil((input - datetime.now(timezone.utc)).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def execute(self, context: Context, input: datetime) -> StepDecision:
        state = agreement_state(context).advance(input)
        STATE.set(context, state)
        export = Export(state.issued)
        if state.next_export_at is None:
            return go_to(ReadTakings, export)
        return go_to_many(
            StepMovement.of(WaitForExport, state.next_export_at),
            StepMovement.of(ReadTakings, export),
        )


# dex:group group-id:book group-label:"Book export"
# dex:explanation text:"Read and preserve the amount for this numbered export."
class ReadTakings(Step[Export]):
    def __init__(self, base_url: str):
        self.base_url = base_url

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        result = await service_call(
            self.base_url, "GET", "/meters/takings", 15,
            params={"agreement_id": context.flow_id, "export_number": input.number},
        )
        amount = result.get("amount_cents")
        if type(amount) is not int:
            raise ServiceError("/meters/takings: expected integer amount_cents")
        return go_to(BookExport, replace(input, amount_cents=amount))


# dex:group group-id:book group-label:"Book export"
# dex:explanation text:"Book the preserved amount with the export's stable ledger reference."
class BookExport(Step[Export]):
    def __init__(self, base_url: str):
        self.base_url = base_url

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=2, minutes=1),
            heartbeat_timeout=timedelta(hours=2, minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(hours=8)),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(self, context: AsyncContext, input: Export) -> StepDecision:
        if input.amount_cents is None:
            raise ValueError("A booking requires an amount")
        reference = booking_reference(context.flow_id, input.number)
        result = await service_call(
            self.base_url, "POST", "/ledger/bookings", LEDGER_TIMEOUT,
            body={
                "agreement_id": context.flow_id,
                "export_number": input.number,
                "reference": reference,
                "amount_cents": input.amount_cents,
            },
        )
        if result.get("reference") != reference or not result.get("booking_id"):
            raise ServiceError("/ledger/bookings: missing booking ID or mismatched reference")
        return go_to(RecordBooking, input.number)


# dex:group group-id:book group-label:"Book export"
# dex:explanation text:"Make the exhausted export and its failure reason visible to operators."
class RecordFailure(Step[Export]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCKS)

    def execute(self, context: Context, input: Export) -> StepDecision:
        state = agreement_state(context)
        failure = context.recovery_error
        if failure is None:
            raise RuntimeError("Missing export recovery error")
        record = FailedExport(
            export=input,
            reference=booking_reference(context.flow_id, input.number),
            reason=failure.detail or failure.error_type,
            stage="read_takings" if input.amount_cents is None else "book_export",
        )
        STATE.set(context, replace(state, failures={**state.failures, str(input.number): record}))
        return dead_end()


# dex:group group-id:book group-label:"Book export"
# dex:explanation text:"Count a successful treasury booking toward agreement completion."
class RecordBooking(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=STATE_LOCKS)

    def execute(self, context: Context, input: int) -> StepDecision:
        state = agreement_state(context)
        state = replace(state, booked=state.booked + 1)
        STATE.set(context, state)
        if state.done == state.total_exports:
            return go_to(FinishAgreement, None)
        return dead_end()


# dex:group group-id:finish group-label:"Finish agreement"
# dex:explanation text:"Complete the agreement after every export is booked or skipped."
class FinishAgreement(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(agreement_state(context))


class ParkingTreasuryAgreement(Flow[StartAgreement]):
    def __init__(self, base_url: str):
        self.initialize = InitializeAgreement()
        self.wait_for_export = WaitForExport()
        self.read_takings = ReadTakings(base_url)
        self.book_export = BookExport(base_url)
        self.record_failure = RecordFailure()
        self.record_booking = RecordBooking()
        self.finish = FinishAgreement()

    def get_steps(self) -> StepList[StartAgreement]:
        return StepList.start_step(self.initialize).other_steps(
            self.wait_for_export, self.read_takings, self.book_export,
            self.record_failure, self.record_booking, self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=STATE_LOCKS)
    def override_next_export(self, context: Context, action: str) -> RPCResult[ActionResult]:
        if action not in ("run", "skip"):
            return RPCResult(ActionResult(False, "Expected run or skip"))
        state = STATE.get(context)
        if state is None:
            # Raise before a transactional result can record the request ID.
            raise RuntimeError("Agreement is still initializing")
        if state.next_export_at is None:
            return RPCResult(ActionResult(False, "All export slots have been issued"))

        state = state.advance(datetime.now(timezone.utc))
        if action == "skip":
            state = replace(state, skipped=state.skipped + 1)
        STATE.set(context, state)

        next_steps = []
        if state.next_export_at is not None:
            next_steps.append(StepMovement.of(WaitForExport, state.next_export_at))
        if action == "run":
            next_steps.append(StepMovement.of(ReadTakings, Export(state.issued)))
        elif state.done == state.total_exports:
            next_steps.append(StepMovement.of(FinishAgreement, None))
        return RPCResult(
            ActionResult(True, f"{action} accepted", state.issued),
            next_steps=tuple(next_steps),
        ).with_canceling_steps(WaitForExport)

    @rpc(lock_attributes=STATE_LOCKS)
    def resolve_failed_export(
        self, context: Context, input: FailureDecision
    ) -> RPCResult[ActionResult]:
        state = agreement_state(context)
        if input.action not in ("retry", "skip"):
            return RPCResult(ActionResult(False, "Expected retry or skip"))
        key = str(input.export_number)
        failure = state.failures.get(key)
        if failure is None:
            return RPCResult(ActionResult(False, "This export is not awaiting a decision"))

        failures = dict(state.failures)
        del failures[key]
        skipped = state.skipped + (input.action == "skip")
        state = replace(state, failures=failures, skipped=skipped)
        STATE.set(context, state)

        result = ActionResult(True, f"{input.action} accepted", input.export_number)
        if input.action == "retry":
            if failure.export.amount_cents is None:
                return RPCResult(result, next_steps=(StepMovement.of(ReadTakings, failure.export),))
            return RPCResult(result, next_steps=(StepMovement.of(BookExport, failure.export),))
        if state.done == state.total_exports:
            return RPCResult(result, next_steps=(StepMovement.of(FinishAgreement, None),))
        return RPCResult(result)

"""Durable reminder schedule for one prescription fill."""

import asyncio
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from hashlib import sha256
from math import ceil
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

REMINDER_INTERVAL = timedelta(days=3)
RETRY_INTERVAL = timedelta(seconds=15)
SMS_TIMEOUT_SECONDS = 6
SEND_METHOD_TIMEOUT = timedelta(seconds=12)


@dataclass(frozen=True)
class PrescriptionFill:
    phone_number: str
    first_reminder: str


class EndReason(StrEnum):
    REFILLED = "refilled"
    STOP = "stop"


@dataclass(frozen=True)
class ReminderProgress:
    first_reminder_unreadable: bool
    next_reminder_at: datetime
    reminders_sent: int = 0
    delivery_confirmation_pending: bool = False


END_REASON = Attribute("end-reason", EndReason, writes_require_lock=True)
PROGRESS = Attribute("reminder-progress", ReminderProgress, writes_require_lock=END_REASON)
PHONE_NUMBER = Attribute("phone-number", str)
ENDED = Channel("reminders-ended", type(None))


def parse_local_time(value: str) -> datetime | None:
    """Resolve local wall time to UTC, choosing the earlier instant in an overlap."""
    try:
        date, time, zone = value.split()
        local = datetime.strptime(f"{date} {time}", "%Y-%m-%d %H:%M")
        tz = ZoneInfo(zone)
        candidates = (
            local.replace(tzinfo=tz, fold=fold).astimezone(UTC) for fold in (0, 1)
        )
        return min(
            (
                instant
                for instant in candidates
                if instant.astimezone(tz).replace(tzinfo=None) == local
            ),
            default=None,
        )
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return None


def sms_reference(flow_id: str, ordinal: int) -> str:
    # Keep the key independent of the Step execution ID and Worker attempt.
    digest = sha256(flow_id.encode()).hexdigest()
    return f"refill-{digest}-{ordinal}"


# dex:group group-id:setup group-label:"Set first reminder"
# dex:explanation text:"Resolve the pharmacy time or record an immediate fallback."
class SetFirstReminder(Step[PrescriptionFill]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(END_REASON.lock(),))

    def execute(self, context: Context, input: PrescriptionFill) -> StepDecision:
        due = parse_local_time(input.first_reminder)
        first_due = due if due is not None else context.flow_started_at
        PHONE_NUMBER.set(context, input.phone_number)
        PROGRESS.set(context, ReminderProgress(due is None, first_due))
        return go_to(WaitForReminder, first_due)


# dex:group group-id:wait group-label:"Wait for reminder"
# dex:explanation text:"Wait until the next due time or until the patient ends reminders."
class WaitForReminder(Step[datetime]):
    def wait_for(self, context: Context, input: datetime) -> Wait:
        if END_REASON.get(context) is not None:
            return Wait.skip_immediately()
        seconds = max(0, ceil((input - datetime.now(UTC)).total_seconds()))
        return Wait.any_of(
            Timer.by_duration(timedelta(seconds=seconds), condition_id="reminder-due"),
            ENDED.for_one(),
        )

    def execute(self, context: Context, input: datetime) -> StepDecision:
        reason = END_REASON.get(context)
        if reason is not None:
            return graceful_complete(reason)
        return go_to(SendReminder, None)


# dex:group group-id:send group-label:"Send reminder"
# dex:explanation text:"Send one SMS with a stable reference and count it when the gateway confirms application."
class SendReminder(Step[None]):
    def __init__(self, sms: httpx.AsyncClient) -> None:
        self.sms = sms

    def get_step_options(self) -> StepOptions:
        # One bounded attempt per lock acquisition. Backoff happens in a Timer,
        # which leaves the lock available to refill and STOP.
        return StepOptions(
            execute_durability=StepDurability.SYNC,
            execute_lock_attributes=(END_REASON.lock(),),
            execute_method_timeout=SEND_METHOD_TIMEOUT,
            heartbeat_timeout=SEND_METHOD_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=1),
        ).on_execute_failure_proceed_to(RecoverInterruptedSend)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        reason = END_REASON.get(context)
        if reason is not None:
            return graceful_complete(reason)

        progress = PROGRESS.get(context)
        ordinal = progress.reminders_sent + 1
        payload = {
            "reference": sms_reference(context.flow_id, ordinal),
            "phone_number": PHONE_NUMBER.get(context),
            "text": "Your prescription is due for a refill. Reply STOP to end reminders.",
            "tag": f"{context.flow_id}:{ordinal}",
        }
        if context.is_cancellation_requested():
            raise asyncio.CancelledError
        try:
            async with asyncio.timeout(SMS_TIMEOUT_SECONDS):
                response = await self.sms.post("/sms/messages", json=payload)
                # The provided gateway documents 504 as a timeout after application.
                if response.status_code != 504:
                    response.raise_for_status()
        except (TimeoutError, httpx.HTTPError):
            PROGRESS.set(context, replace(progress, delivery_confirmation_pending=True))
            return go_to(WaitForReminder, datetime.now(UTC) + RETRY_INTERVAL)

        next_due = datetime.now(UTC) + REMINDER_INTERVAL
        PROGRESS.set(context, ReminderProgress(progress.first_reminder_unreadable, next_due, ordinal))
        return go_to(WaitForReminder, next_due)


# dex:group group-id:send group-label:"Send reminder"
# dex:explanation text:"Recover an interrupted send using the same reminder number and gateway reference."
class RecoverInterruptedSend(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(END_REASON.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        progress = PROGRESS.get(context)
        PROGRESS.set(context, replace(progress, delivery_confirmation_pending=True))
        reason = END_REASON.get(context)
        if reason is not None:
            return graceful_complete(reason)
        return go_to(WaitForReminder, datetime.now(UTC) + RETRY_INTERVAL)


class PrescriptionReminderFlow(Flow[PrescriptionFill]):
    def __init__(self, sms: httpx.AsyncClient) -> None:
        self.setup = SetFirstReminder()
        self.wait = WaitForReminder()
        self.send = SendReminder(sms)
        self.recover = RecoverInterruptedSend()

    def get_steps(self) -> StepList[PrescriptionFill]:
        return StepList.start_step(self.setup).other_steps(self.wait, self.send, self.recover)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(END_REASON, PROGRESS, PHONE_NUMBER, ENDED)

    @rpc(lock_attributes=(END_REASON.lock(),), lock_wait=timedelta(seconds=20))
    def end_reminders(self, context: Context, input: EndReason) -> RPCResult[EndReason]:
        reason = END_REASON.get(context)
        if reason is None:
            END_REASON.set(context, input)
            ENDED.publish(context, None)
            reason = input
        return RPCResult(reason)

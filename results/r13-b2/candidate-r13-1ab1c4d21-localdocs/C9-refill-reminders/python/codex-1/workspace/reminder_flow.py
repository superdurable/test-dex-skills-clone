"""Durable scheduling, dispatch, and opt-out for one prescription fill."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from enum import Enum
from hashlib import sha256
import json
import math
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepAttemptProgress,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    rpc,
)


REMINDER_INTERVAL = timedelta(days=3)
GATEWAY_RETRY_DELAY = timedelta(seconds=30)
LOCAL_TIME_FORMAT = re.compile(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+(\S+)", re.ASCII)

FIRST_TIME_UNREADABLE = Attribute("first-time-unreadable", bool)
NEXT_ATTEMPT_AT = Attribute("next-attempt-at", datetime)
REMINDERS_SENT = Attribute("reminders-sent", int)
DELIVERY_UNCERTAIN = Attribute("delivery-uncertain", bool)
STOP_REASON = Attribute("stop-reason", str)
STOP_SIGNAL = Channel("stop-signal", bool)


class StopReason(str, Enum):
    REFILLED = "refilled"
    SMS_STOP = "sms_stop"


@dataclass(frozen=True)
class PrescriptionFill:
    phone_number: str
    first_reminder: str


def parse_local_time(value: str) -> datetime | None:
    """Return the unique UTC instant for the entered local date and time."""
    match = LOCAL_TIME_FORMAT.fullmatch(value.strip())
    if match is None:
        return None

    try:
        local = datetime.strptime(match[1], "%Y-%m-%d %H:%M")
        zone = ZoneInfo(match[2])
        # A gap fails the round trip. A fold maps to two distinct UTC times.
        instants = set()
        for fold in (0, 1):
            utc = local.replace(tzinfo=zone, fold=fold).astimezone(UTC)
            if utc.astimezone(zone).replace(tzinfo=None) == local:
                instants.add(utc)
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return None

    if len(instants) == 1:
        return instants.pop()
    return None


class SmsGateway:
    def __init__(self, base_url: str) -> None:
        self.messages_url = base_url.rstrip("/") + "/sms/messages"

    def send(self, phone_number: str, reference: str, tag: str) -> bool:
        request = Request(
            self.messages_url,
            data=json.dumps({
                "reference": reference,
                "phone_number": phone_number,
                "text": "Your prescription is due for a refill. Reply STOP to end reminders.",
                "tag": tag,
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=6) as response:
                return response.status == 200
        except HTTPError as error:
            with error:
                if error.code == 504:
                    # SERVICES.md defines this response as a timeout after apply.
                    return True
                return False
        except (URLError, TimeoutError, ConnectionError):
            return False


# dex:group group-id:setup group-label:"Schedule first reminder"
# dex:explanation text:"Resolve the chosen time and record any unreadable input."
class ScheduleFirstReminder(Step[PrescriptionFill]):
    def execute(self, context: Context, input: PrescriptionFill) -> StepDecision:
        first_at = parse_local_time(input.first_reminder)
        FIRST_TIME_UNREADABLE.set(context, first_at is None)
        NEXT_ATTEMPT_AT.set(context, first_at or context.flow_started_at)
        return go_to(SendReminder, input.phone_number)


# dex:group group-id:reminders group-label:"Send reminders"
# dex:explanation text:"Wait for the next due time or stop signal, then dispatch any reminder still due."
class SendReminder(Step[str]):
    def __init__(self, gateway: SmsGateway) -> None:
        self.gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(STOP_REASON.lock(),),
            execute_method_timeout=timedelta(seconds=15),
            execute_retry=RetryPolicy(total_duration=timedelta(seconds=45)),
        ).on_execute_failure_proceed_to(RescheduleUnconfirmedSend)

    def wait_for(self, context: Context, input: str) -> Wait:
        due_at = NEXT_ATTEMPT_AT.get(context)
        seconds = max(0, math.ceil((due_at - datetime.now(UTC)).total_seconds()))
        return Wait.any_of(
            STOP_SIGNAL.for_one(),
            Timer.by_duration(timedelta(seconds=seconds), condition_id="reminder-due"),
        )

    def execute(self, context: Context, input: str) -> StepDecision:
        reason = STOP_REASON.get(context)
        if reason:
            NEXT_ATTEMPT_AT.delete(context)
            # Keep the stopped fill readable and its Flow ID reserved indefinitely.
            return dead_end()

        ordinal = REMINDERS_SENT.get(context) + 1
        tag = f"{context.flow_id}:{ordinal}"
        reference = "refill-" + sha256(tag.encode("utf-8")).hexdigest()
        if context.is_cancellation_requested():
            # Dex discards the result of an already canceled attempt.
            return go_to(SendReminder, input)
        if not self.gateway.send(input, reference, tag):
            DELIVERY_UNCERTAIN.set(context, True)
            NEXT_ATTEMPT_AT.set(context, datetime.now(UTC) + GATEWAY_RETRY_DELAY)
            return go_to(SendReminder, input)

        REMINDERS_SENT.set(context, ordinal)
        DELIVERY_UNCERTAIN.set(context, False)
        NEXT_ATTEMPT_AT.set(context, datetime.now(UTC) + REMINDER_INTERVAL)
        return go_to(SendReminder, input)


# dex:group group-id:reminders group-label:"Send reminders"
# dex:explanation text:"Rearm an interrupted dispatch using the same reminder reference."
class RescheduleUnconfirmedSend(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        failure = context.recovery_error
        if failure is not None and failure.attempt_progress != StepAttemptProgress.NOT_STARTED:
            DELIVERY_UNCERTAIN.set(context, True)
        NEXT_ATTEMPT_AT.set(context, datetime.now(UTC) + GATEWAY_RETRY_DELAY)
        return go_to(SendReminder, input)


class PrescriptionReminderFlow(Flow[PrescriptionFill]):
    def __init__(self, gateway: SmsGateway) -> None:
        self.schedule_first_reminder = ScheduleFirstReminder()
        self.send_reminder = SendReminder(gateway)
        self.reschedule = RescheduleUnconfirmedSend()

    def get_steps(self) -> StepList[PrescriptionFill]:
        return StepList.start_step(self.schedule_first_reminder).other_steps(
            self.send_reminder, self.reschedule
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            FIRST_TIME_UNREADABLE, NEXT_ATTEMPT_AT, REMINDERS_SENT,
            DELIVERY_UNCERTAIN, STOP_REASON, STOP_SIGNAL,
        )

    @rpc(lock_attributes=(STOP_REASON.lock(),))
    def end_reminders(self, context: Context, input: StopReason) -> RPCResult[str]:
        reason = STOP_REASON.get(context)
        if reason:
            return RPCResult(reason)

        STOP_REASON.set(context, input.value)
        STOP_SIGNAL.publish(context, True)
        return RPCResult(input.value)

"""Prescription refill reminders as one Dex Flow per prescription."""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from services import send_sms

REMINDER_INTERVAL = timedelta(days=3)
SMS_TIMEOUT = timedelta(seconds=15)

# Status values
ACTIVE = "ACTIVE"
ENDED = "ENDED"
# End reasons the pharmacist sees
REFILLED = "REFILLED"
STOPPED = "PATIENT_REPLIED_STOP"


@dataclass(frozen=True)
class ReminderRequest:
    patient_phone: str
    # Local date, time and zone as typed by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin".
    first_reminder_at: str
    message: str = "Time to refill your prescription."


@dataclass(frozen=True)
class ReminderDue:
    sequence: int  # 1-based number of the reminder; it is part of the SMS reference
    delay_seconds: int  # wait before this reminder is due


@dataclass(frozen=True)
class ReminderResult:
    outcome: str
    end_reason: str
    reminders_sent: int


@dataclass(frozen=True)
class EndAnswer:
    ended_now: bool  # False when the reminders had already ended
    end_reason: str  # the reason that stands


STATUS = Attribute("status", str)
END_REASON = Attribute("end-reason", str)
REMINDERS_SENT = Attribute("reminders-sent", int)
FAILED_REMINDERS = Attribute("failed-reminders", int)
FIRST_REMINDER_INPUT = Attribute("first-reminder-input", str)
FIRST_REMINDER_UTC = Attribute("first-reminder-utc", str)
TIME_UNREADABLE = Attribute("first-reminder-time-unreadable", bool)
PATIENT_PHONE = Attribute("patient-phone", str)
MESSAGE = Attribute("message", str)
REFILL_SIGNAL = Channel("refill-signal", str)
STOP_SIGNAL = Channel("stop-signal", str)


def parse_first_reminder(text: object) -> Optional[datetime]:
    """Return the UTC instant, or None if the text cannot be read.

    Format: "YYYY-MM-DD HH:MM <IANA zone>". A local time that does not exist
    (skipped by a clock change) is unreadable. An ambiguous local time (repeated
    by a clock change) takes its first occurrence.
    """
    try:
        if not isinstance(text, str):
            return None
        parts = text.split()
        if len(parts) != 3:
            return None
        local = datetime.strptime(f"{parts[0]} {parts[1]}", "%Y-%m-%d %H:%M")
        zone = ZoneInfo(parts[2])
        aware = local.replace(tzinfo=zone, fold=0)
        utc = aware.astimezone(timezone.utc)
        if utc.astimezone(zone).replace(tzinfo=None) != local:
            return None  # nonexistent local time
        return utc
    except Exception:  # any unreadable input must fall back, never fail the Flow
        return None


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Read the chosen first reminder time and work out how long to wait."
class PlanFirstReminder(Step[ReminderRequest]):
    def execute(self, context: Context, input: ReminderRequest) -> StepDecision:
        STATUS.set(context, ACTIVE)
        REMINDERS_SENT.set(context, 0)
        FIRST_REMINDER_INPUT.set(context, input.first_reminder_at if isinstance(input.first_reminder_at, str) else "")
        PATIENT_PHONE.set(context, input.patient_phone)
        MESSAGE.set(context, input.message)
        due = parse_first_reminder(input.first_reminder_at)
        if due is None:
            TIME_UNREADABLE.set(context, True)
            delay = 0
        else:
            TIME_UNREADABLE.set(context, False)
            FIRST_REMINDER_UTC.set(context, due.isoformat())
            # flow_started_at is durable and identical on retries, so the delay is stable.
            delay = max(0, int((due - context.flow_started_at).total_seconds()))
        return go_to(AwaitReminder, ReminderDue(sequence=1, delay_seconds=delay))


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Wait for the reminder to be due, or for a refill or STOP reply to end the reminders."
class AwaitReminder(Step[ReminderDue]):
    def wait_for(self, context: Context, input: ReminderDue) -> Wait:
        return Wait.any_of(
            REFILL_SIGNAL.for_one(),
            STOP_SIGNAL.for_one(),
            Timer.by_duration(timedelta(seconds=input.delay_seconds)),
        )

    def execute(self, context: Context, input: ReminderDue) -> StepDecision:
        if STATUS.get(context) == ENDED:
            return go_to(EndReminders, END_REASON.get(context))
        if context.has_timer_fired():
            return go_to(SendReminder, input)
        # Signal consumed but status not ended: cannot happen; end defensively on the signal.
        return go_to(EndReminders, END_REASON.get(context))


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Send one reminder text, count it, and arm the next one three days later."
class SendReminder(Step[ReminderDue]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SMS_TIMEOUT + timedelta(seconds=15),
            # Same reference on every attempt, so retrying a timed-out send is safe.
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=10)),
            # The RPCs take this lock too: once an end is recorded no further send starts,
            # and an end is recorded only after an in-flight send has finished.
            execute_lock_attributes=(STATUS.lock(),),
        ).on_execute_failure_proceed_to(SkipFailedReminder)

    def execute(self, context: Context, input: ReminderDue) -> StepDecision:
        if STATUS.get(context) == ENDED:
            return go_to(EndReminders, END_REASON.get(context))
        reference = f"{context.flow_id}-reminder-{input.sequence}"
        receipt = send_sms(PATIENT_PHONE.get(context), MESSAGE.get(context), reference)
        if not receipt.accepted:
            raise RuntimeError("SMS gateway rejected the reminder")
        REMINDERS_SENT.set(context, input.sequence if REMINDERS_SENT.get(context) < input.sequence else REMINDERS_SENT.get(context))
        return go_to(
            AwaitReminder,
            ReminderDue(sequence=input.sequence + 1, delay_seconds=int(REMINDER_INTERVAL.total_seconds())),
        )


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Record that a reminder could not be sent after retries and keep to the three-day schedule."
class SkipFailedReminder(Step[ReminderDue]):
    def execute(self, context: Context, input: ReminderDue) -> StepDecision:
        FAILED_REMINDERS.set(context, FAILED_REMINDERS.get(context) + 1)
        return go_to(
            AwaitReminder,
            ReminderDue(sequence=input.sequence + 1, delay_seconds=int(REMINDER_INTERVAL.total_seconds())),
        )


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Close the Flow with the recorded reason the reminders ended."
class EndReminders(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return graceful_complete(
            ReminderResult("ENDED", END_REASON.get(context), REMINDERS_SENT.get(context))
        )


def _end(context: Context, reason: str, signal: Channel) -> RPCResult[EndAnswer]:
    # First end wins; a later one only reports the reason that already stands.
    if STATUS.get(context) == ENDED:
        return RPCResult(EndAnswer(False, END_REASON.get(context)))
    STATUS.set(context, ENDED)
    END_REASON.set(context, reason)
    signal.publish(context, reason)  # wakes the waiting Step
    return RPCResult(EndAnswer(True, reason))


class PrescriptionReminderFlow(Flow[ReminderRequest]):
    def __init__(self) -> None:
        self.plan_first_reminder = PlanFirstReminder()
        self.await_reminder = AwaitReminder()
        self.send_reminder = SendReminder()
        self.skip_failed_reminder = SkipFailedReminder()
        self.end_reminders = EndReminders()

    def get_steps(self) -> StepList[ReminderRequest]:
        return StepList.start_step(self.plan_first_reminder).other_steps(
            self.await_reminder, self.send_reminder, self.skip_failed_reminder, self.end_reminders
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, END_REASON, REMINDERS_SENT, FAILED_REMINDERS, FIRST_REMINDER_INPUT,
            FIRST_REMINDER_UTC, TIME_UNREADABLE, PATIENT_PHONE, MESSAGE, REFILL_SIGNAL, STOP_SIGNAL,
        )

    # dex:field attribute-key:status value-type:string editable:false description:"Reminder status" ui-slot:status
    # dex:field attribute-key:end-reason value-type:string editable:false description:"Why reminders ended"
    # dex:field attribute-key:reminders-sent value-type:int64 editable:false description:"Reminders sent"
    @rpc(name="GetDexSummary", timeout=timedelta(seconds=10))
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "status": STATUS.get(context),
            "end-reason": END_REASON.get(context),
            "reminders-sent": REMINDERS_SENT.get(context),
        })

    # dex:field attribute-key:status value-type:string editable:false description:"Reminder status" ui-slot:status
    # dex:field attribute-key:end-reason value-type:string editable:false description:"Why reminders ended"
    # dex:field attribute-key:reminders-sent value-type:int64 editable:false description:"Reminders sent"
    # dex:field attribute-key:failed-reminders value-type:int64 editable:false description:"Reminders that could not be sent"
    # dex:field attribute-key:first-reminder-input value-type:string editable:false description:"First reminder time as entered"
    # dex:field attribute-key:first-reminder-utc value-type:string editable:false description:"First reminder time (UTC)"
    # dex:field attribute-key:first-reminder-time-unreadable value-type:bool editable:false description:"Chosen time was unreadable"
    @rpc(name="GetDexDisplay", timeout=timedelta(seconds=10))
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "status": STATUS.get(context),
            "end-reason": END_REASON.get(context),
            "reminders-sent": REMINDERS_SENT.get(context),
            "failed-reminders": FAILED_REMINDERS.get(context),
            "first-reminder-input": FIRST_REMINDER_INPUT.get(context),
            "first-reminder-utc": FIRST_REMINDER_UTC.get(context),
            "first-reminder-time-unreadable": TIME_UNREADABLE.get(context),
        })

    @rpc(timeout=timedelta(seconds=30), lock_attributes=(STATUS.lock(),))
    def record_refill(self, context: Context) -> RPCResult[EndAnswer]:
        return _end(context, REFILLED, REFILL_SIGNAL)

    @rpc(timeout=timedelta(seconds=30), lock_attributes=(STATUS.lock(),))
    def record_stop_reply(self, context: Context) -> RPCResult[EndAnswer]:
        return _end(context, STOPPED, STOP_SIGNAL)

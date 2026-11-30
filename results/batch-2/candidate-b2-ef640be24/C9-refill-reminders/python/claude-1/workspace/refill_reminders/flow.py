"""Refill reminders: one Flow per prescription (Reminder pattern)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from .services import send_sms

REMINDER_INTERVAL = timedelta(days=3)
SEND_RETRY_PAUSE = timedelta(hours=1)

# Status values pharmacists see.
SCHEDULED = "SCHEDULED"          # waiting for the first reminder
ACTIVE = "ACTIVE"                # first reminder sent, repeating every 3 days
ENDED = "ENDED"
# End reasons.
REFILLED = "REFILLED"
STOPPED = "STOPPED"


@dataclass(frozen=True)
class ReminderRequest:
    prescription_id: str
    phone: str
    message: str
    first_reminder_local: str  # "2026-12-01 09:00 Europe/Berlin", may be unreadable


@dataclass(frozen=True)
class RemindInput:
    request: ReminderRequest
    delay_seconds: int


STATUS = Attribute("status", str)
END_REASON = Attribute("end-reason", str)          # REFILLED or STOPPED
REMINDERS_SENT = Attribute("reminders-sent", int)
FIRST_REMINDER_AT = Attribute("first-reminder-at", str)   # UTC ISO, or "immediately"
SCHEDULE_PROBLEM = Attribute("schedule-problem", str)     # set when time unreadable
LAST_SEND_PROBLEM = Attribute("last-send-problem", str)

REFILL = Channel("refill", str)
STOP = Channel("stop", str)


def parse_first_reminder(text: str) -> datetime | None:
    """Parse 'YYYY-MM-DD HH:MM Zone' into an aware datetime; None if unreadable."""
    try:
        date_part, time_part, zone_part = text.split()
        naive = datetime.strptime(f"{date_part} {time_part}", "%Y-%m-%d %H:%M")
        zone = ZoneInfo(zone_part)
        local = naive.replace(tzinfo=zone)
        # A wall-clock time inside a DST gap does not exist; treat as unreadable.
        round_trip = local.astimezone(timezone.utc).astimezone(zone)
        if round_trip.replace(tzinfo=None) != naive:
            return None
        return local
    except (ValueError, KeyError, OSError, AttributeError):
        # ZoneInfoNotFoundError is a KeyError; bad keys raise ValueError.
        return None


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Read the chosen first reminder time; if unreadable, remind right away."
class ScheduleFirstReminder(Step[ReminderRequest]):
    def execute(self, context: Context, input: ReminderRequest) -> StepDecision:
        first = parse_first_reminder(input.first_reminder_local)
        if first is None:
            delay = 0
            FIRST_REMINDER_AT.set(context, "immediately")
            SCHEDULE_PROBLEM.set(
                context,
                f"Unreadable first reminder time {input.first_reminder_local!r}; "
                "first reminder sent right away.",
            )
        else:
            utc = first.astimezone(timezone.utc)
            FIRST_REMINDER_AT.set(context, utc.isoformat())
            # Flow start time, never the wall clock, keeps this retry-stable.
            delay = max(0, int((utc - context.flow_started_at).total_seconds()))
        STATUS.set(context, SCHEDULED)
        REMINDERS_SENT.set(context, 0)
        return go_to(Remind, RemindInput(input, delay))


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Wait for the reminder time, refill, or STOP; send the text; rearm."
class Remind(Step[RemindInput]):
    def wait_for(self, context: Context, input: RemindInput) -> Wait:
        # Channels first: when several are ready, the first declared wins.
        return Wait.any_of(
            REFILL.for_one(),
            STOP.for_one(),
            Timer.by_duration(timedelta(seconds=input.delay_seconds)),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                maximum_attempts=8,
            ),
            execute_load_channels=(REFILL, STOP),
        ).on_execute_failure_proceed_to(PauseAfterSendFailure)

    def execute(self, context: Context, input: RemindInput) -> StepDecision:
        if REFILL.results(context) or STOP.results(context):
            reason = REFILLED if REFILL.results(context) else STOPPED
            STATUS.set(context, ENDED)
            END_REASON.set(context, reason)
            return graceful_complete(reason)
        # Timer fired. A refill or STOP that arrived since must still win:
        # leave it queued and wait again, which consumes it before any send.
        if REFILL.pending_messages(context) or STOP.pending_messages(context):
            return go_to(Remind, RemindInput(input.request, 0))

        sent = REMINDERS_SENT.get(context)
        # Same reminder number => same reference on every retry, so the gateway
        # drops a repeat even if an earlier attempt timed out after sending.
        reference = f"{input.request.prescription_id}-reminder-{sent + 1}"
        send_sms(input.request.phone, input.request.message, reference)

        REMINDERS_SENT.set(context, sent + 1)
        STATUS.set(context, ACTIVE)
        LAST_SEND_PROBLEM.set(context, None)
        return go_to(Remind, RemindInput(input.request, int(REMINDER_INTERVAL.total_seconds())))


# dex:group group-id:remind group-label:"Remind"
# dex:explanation text:"Gateway kept failing; note it and try the same reminder again later."
class PauseAfterSendFailure(Step[RemindInput]):
    def execute(self, context: Context, input: RemindInput) -> StepDecision:
        problem = context.recovery_error
        LAST_SEND_PROBLEM.set(
            context, problem.detail if problem is not None else "SMS gateway failed"
        )
        # Same reminder number, same reference: retrying later cannot double-send.
        return go_to(Remind, RemindInput(input.request, int(SEND_RETRY_PAUSE.total_seconds())))


class RefillReminderFlow(Flow[ReminderRequest]):
    def __init__(self) -> None:
        self.schedule_first_reminder = ScheduleFirstReminder()
        self.remind = Remind()
        self.pause_after_send_failure = PauseAfterSendFailure()

    def get_steps(self) -> StepList[ReminderRequest]:
        return StepList.start_step(self.schedule_first_reminder).other_steps(
            self.remind, self.pause_after_send_failure
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, END_REASON, REMINDERS_SENT, FIRST_REMINDER_AT,
            SCHEDULE_PROBLEM, LAST_SEND_PROBLEM, REFILL, STOP,
        )

    @rpc(timeout=timedelta(seconds=10))
    def record_refill(self, context: Context) -> RPCResult[str]:
        REFILL.publish(context, "refilled")
        return RPCResult("accepted")

    @rpc(timeout=timedelta(seconds=10))
    def record_stop_reply(self, context: Context) -> RPCResult[str]:
        STOP.publish(context, "STOP")
        return RPCResult("accepted")

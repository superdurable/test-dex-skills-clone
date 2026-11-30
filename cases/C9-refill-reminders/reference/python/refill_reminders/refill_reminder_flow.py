"""RefillReminderFlow: one run per prescription; reminders until a refill or STOP."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    WaitForFailurePolicy,
    go_to,
    graceful_complete,
    rpc,
)

from refill_reminders.reminder_time import parse_local_reminder_time
from refill_reminders.sms_gateway import SmsGateway

REMINDER_INTERVAL = timedelta(days=3)
REMINDER_TEXT = "Your prescription is ready for a refill. Reply STOP to end these reminders."


@dataclass(frozen=True)
class ReminderTurn:
    """The first turn carries the pharmacy's chosen time; later turns carry their reminder number."""

    patient_phone: str = field(metadata={"dex_json_name": "patientPhone"})
    first_reminder_at: str | None = field(
        default=None, metadata={"dex_json_name": "firstReminderAt"}
    )
    reminder_number: int | None = field(default=None, metadata={"dex_json_name": "reminderNumber"})


REMINDERS_SENT = Attribute("reminders-sent", int)
ENDED_BY = Attribute("ended-by", str)
UNREADABLE_REMINDER_TIME = Attribute("unreadable-time", bool)

REFILLED = Channel("Refilled", type(None))
OPTED_OUT = Channel("OptedOut", type(None))


# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Wait for the reminder time, a refill, or STOP, then send the reminder or end the reminders."
class SendRefillReminder(Step[ReminderTurn]):
    def __init__(self, sms: SmsGateway) -> None:
        self.sms = sms

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_retry=RetryPolicy(maximum_attempts=2),
            wait_for_failure=WaitForFailurePolicy.PROCEED,
        )

    def wait_for(self, context: Context, input: ReminderTurn) -> Wait:
        return Wait.any_of(
            Timer.by_duration(reminder_delay(context, input)),
            REFILLED.for_one(),
            OPTED_OUT.for_one(),
        )

    def execute(self, context: Context, input: ReminderTurn) -> StepDecision:
        reminder_number = input.reminder_number or 1
        if context.wait_for_method_failed():
            # The chosen time was unreadable: send this reminder now instead of failing or waiting.
            if input.first_reminder_at is not None:
                UNREADABLE_REMINDER_TIME.set(context, True)
        elif not context.has_timer_fired():
            ending = "refilled" if REFILLED.results(context) else "opted-out"
            ENDED_BY.set(context, ending)
            return graceful_complete(ending)
        reminder_id = f"{context.flow_id}-reminder-{reminder_number}"
        self.sms.send_text(input.patient_phone, REMINDER_TEXT, reminder_id, tag=reminder_id)
        REMINDERS_SENT.set(context, reminder_number)
        return go_to(
            SendRefillReminder,
            ReminderTurn(patient_phone=input.patient_phone, reminder_number=reminder_number + 1),
        )


# Timers take a delay: measure from Dex's scheduling time for this WaitFor, never the Worker clock.
def reminder_delay(context: Context, turn: ReminderTurn) -> timedelta:
    if turn.first_reminder_at is None:
        return REMINDER_INTERVAL
    first_reminder_instant = parse_local_reminder_time(turn.first_reminder_at)
    delay_seconds = math.ceil((first_reminder_instant - context.first_attempt_at).total_seconds())
    return timedelta(seconds=max(0, delay_seconds))


class RefillReminderFlow(Flow[ReminderTurn]):
    def __init__(self, sms: SmsGateway) -> None:
        self.send_refill_reminder = SendRefillReminder(sms)

    def get_steps(self) -> StepList[ReminderTurn]:
        return StepList.start_step(self.send_refill_reminder)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            REMINDERS_SENT, ENDED_BY, UNREADABLE_REMINDER_TIME, REFILLED, OPTED_OUT
        )

    @rpc
    def record_refill(self, context: Context) -> None:
        REFILLED.publish(context, None)

    @rpc
    def opt_out_of_reminders(self, context: Context) -> None:
        OPTED_OUT.publish(context, None)

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
                 graceful_complete, rpc)

STATUS = Attribute('status', str)
COUNT = Attribute('reminders-sent', int)
UNREADABLE = Attribute('chosen-time-unreadable', bool)
STOP = Channel('termination', str)

@dataclass(frozen=True)
class Prescription:
    prescription_id: str
    phone: str
    first_reminder: str


def first_delay(text: str, started_at: datetime) -> tuple[timedelta, bool]:
    try:
        local_text, zone_name = text.rsplit(' ', 1)
        local = datetime.strptime(local_text, '%Y-%m-%d %H:%M')
        zone = ZoneInfo(zone_name)
        aware = local.replace(tzinfo=zone, fold=0)
        # Reject nonexistent and ambiguous local times rather than silently shifting them.
        utc = aware.astimezone(timezone.utc)
        if utc.astimezone(zone).replace(tzinfo=None) != local or (
            local.replace(tzinfo=zone, fold=1).utcoffset() != aware.utcoffset()
        ):
            raise ValueError('ambiguous or nonexistent local time')
        seconds = max(0, int((utc - started_at).total_seconds()))
        return timedelta(seconds=seconds), False
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return timedelta(0), True


def send_sms(phone: str, reference: str) -> bool:
    """Fixed-result stand-in for an idempotent SMS gateway."""
    return True

# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Validate the selected local time and schedule the first reminder."
class ScheduleFirstReminder(Step[Prescription]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: Prescription) -> StepDecision:
        delay, unreadable = first_delay(input.first_reminder, context.flow_started_at)
        UNREADABLE.set(context, unreadable)
        if STATUS.get(context) in ('refilled', 'stop'):
            return graceful_complete(STATUS.get(context))
        STATUS.set(context, 'active')
        return go_to(AwaitReminder, ReminderWait(input, int(delay.total_seconds())))

@dataclass(frozen=True)
class ReminderWait:
    prescription: Prescription
    seconds: int

# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Wait for the next reminder or a termination event."
class AwaitReminder(Step[ReminderWait]):
    def wait_for(self, context: Context, input: ReminderWait) -> Wait:
        return Wait.any_of(STOP.for_one(), Timer.by_duration(timedelta(seconds=input.seconds)))

    def execute(self, context: Context, input: ReminderWait) -> StepDecision:
        if not context.has_timer_fired():
            return graceful_complete(STATUS.get(context))
        return go_to(SendReminder, input.prescription)

# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Send one idempotent reminder and schedule the next one."
class SendReminder(Step[Prescription]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),), execute_method_timeout=timedelta(seconds=10))

    def execute(self, context: Context, input: Prescription) -> StepDecision:
        if STATUS.get(context) in ('refilled', 'stop'):
            return graceful_complete(STATUS.get(context))
        count = COUNT.get(context) or 0
        reference = f'{context.flow_id}:reminder:{count + 1}'
        if not send_sms(input.phone, reference):
            raise RuntimeError('SMS gateway failed')
        COUNT.set(context, count + 1)
        return go_to(AwaitReminder, ReminderWait(input, 3 * 24 * 60 * 60))

class PrescriptionReminders(Flow[Prescription]):
    def __init__(self) -> None:
        self.schedule = ScheduleFirstReminder()
        self.await_reminder = AwaitReminder()
        self.send = SendReminder()

    def get_steps(self) -> StepList[Prescription]:
        return StepList.start_step(self.schedule).other_steps(self.await_reminder, self.send)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, COUNT, UNREADABLE, STOP)

    @rpc(lock_attributes=(STATUS.lock(),))
    def record_refill(self, context: Context) -> RPCResult[str]:
        status = STATUS.get(context)
        if status not in ('refilled', 'stop'):
            status = 'refilled'
            STATUS.set(context, status)
            STOP.publish(context, status)
        return RPCResult(status)

    @rpc(lock_attributes=(STATUS.lock(),))
    def record_stop(self, context: Context) -> RPCResult[str]:
        status = STATUS.get(context)
        if status not in ('refilled', 'stop'):
            status = 'stop'
            STATUS.set(context, status)
            STOP.publish(context, status)
        return RPCResult(status)

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
import hashlib

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
                 graceful_complete, rpc)

@dataclass(frozen=True)
class Prescription:
    prescription_id: str
    phone: str
    chosen_time: str

@dataclass(frozen=True)
class Schedule:
    prescription: Prescription
    delay_seconds: int

STATUS = Attribute('status', str)
COUNT = Attribute('reminders-sent', int)
UNREADABLE = Attribute('chosen-time-unreadable', bool)
END = Channel('ended', str)


def first_delay(text: str, started_at: datetime) -> tuple[int, bool]:
    try:
        date_text, time_text, zone_text = text.strip().split()
        local = datetime.strptime(date_text + ' ' + time_text, '%Y-%m-%d %H:%M')
        zone = ZoneInfo(zone_text)
        # Reject nonexistent and ambiguous local times, rather than guessing.
        candidates = {local.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc)
                      for fold in (0, 1)}
        candidates = {v for v in candidates if v.astimezone(zone).replace(tzinfo=None) == local}
        if len(candidates) != 1:
            raise ValueError('ambiguous or nonexistent local time')
        seconds = int((candidates.pop() - started_at).total_seconds())
        return max(0, seconds), False
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return 0, True


def send_sms(phone: str, reference: str, timeout_seconds: int) -> bool:
    """Fixed-result stand-in: a real gateway must deduplicate reference durably."""
    return True

# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Validate the selected local time and prepare the first reminder."
class Prepare(Step[Prescription]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: Prescription) -> StepDecision:
        delay, unreadable = first_delay(input.chosen_time, context.flow_started_at)
        UNREADABLE.set(context, unreadable)
        if not STATUS.get(context):
            STATUS.set(context, 'active')
        COUNT.set(context, 0)
        return go_to(AwaitReminder, Schedule(input, delay))

# dex:group group-id:reminders group-label:"Reminders"
# dex:explanation text:"Wait for the next reminder or a refill or STOP."
class AwaitReminder(Step[Schedule]):
    def wait_for(self, context: Context, input: Schedule) -> Wait:
        return Wait.any_of(END.for_one(), Timer.by_duration(timedelta(seconds=input.delay_seconds)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),), execute_method_timeout=timedelta(seconds=15))

    def execute(self, context: Context, input: Schedule) -> StepDecision:
        status = STATUS.get(context)
        if status in ('refilled', 'stop'):
            return graceful_complete(status)
        if not context.has_timer_fired():
            reason = END.results(context)[0]
            STATUS.set(context, reason)
            return graceful_complete(reason)
        count = COUNT.get(context) or 0
        reference = hashlib.sha256(f'{context.flow_id}:{context.run_id}:{count + 1}'.encode()).hexdigest()
        if not send_sms(input.prescription.phone, reference, timeout_seconds=10):
            raise RuntimeError('SMS gateway did not confirm acceptance')
        COUNT.set(context, count + 1)
        return go_to(AwaitReminder, Schedule(input.prescription, 3 * 24 * 60 * 60))

class PrescriptionReminder(Flow[Prescription]):
    def __init__(self) -> None:
        self.prepare = Prepare()
        self.await_reminder = AwaitReminder()

    def get_steps(self) -> StepList[Prescription]:
        return StepList.start_step(self.prepare).other_steps(self.await_reminder)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, COUNT, UNREADABLE, END)

    @rpc(lock_attributes=(STATUS.lock(),))
    def end_reminders(self, context: Context, reason: str) -> RPCResult[str]:
        if reason not in ('refilled', 'stop'):
            raise ValueError('reason must be refilled or stop')
        previous = STATUS.get(context)
        if previous in ('refilled', 'stop'):
            return RPCResult(previous)
        STATUS.set(context, reason)
        END.publish(context, reason)
        return RPCResult(reason)

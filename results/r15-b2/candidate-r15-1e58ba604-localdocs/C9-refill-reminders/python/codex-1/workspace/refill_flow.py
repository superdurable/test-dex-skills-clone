"""Durable prescription refill reminders."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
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
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

REMINDER_INTERVAL = timedelta(days=3)
FIRST_REMINDER_AT = Attribute("first_reminder_at", datetime)
UNREADABLE_FIRST_TIME = Attribute("unreadable_first_time", bool)
NEXT_REMINDER_AT = Attribute("next_reminder_at", datetime)
REMINDERS_SENT = Attribute("reminders_sent", int)
STOP_REASON = Attribute("stop_reason", str)
STOP_REQUESTED = Channel("stop_requested", str)


@dataclass(frozen=True)
class PrescriptionFill:
    fill_id: str
    phone_number: str
    first_reminder: str


@dataclass(frozen=True)
class ReminderOutcome:
    stop_reason: str
    reminders_sent: int


def parse_first_reminder(value: str) -> datetime | None:
    """Return the UTC instant, or None for invalid or nonexistent local times."""
    try:
        date, time, zone_name = value.split()
        local = datetime.strptime(f"{date} {time}", "%Y-%m-%d %H:%M")
        zone = ZoneInfo(zone_name)
        instant = local.replace(tzinfo=zone, fold=0).astimezone(UTC)
        if instant.astimezone(zone).replace(tzinfo=None) == local:
            return instant
    except (ValueError, ZoneInfoNotFoundError, OverflowError):
        return None
    return None


def reminder_reference(flow_id: str, number: int) -> str:
    fill_key = sha256(flow_id.encode("utf-8")).hexdigest()
    return f"refill-{fill_key}-{number}"


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Resolve the pharmacy's chosen local time or schedule an immediate reminder."
class ScheduleFirstReminder(Step[PrescriptionFill]):
    def execute(self, context: Context, input: PrescriptionFill) -> StepDecision:
        chosen = parse_first_reminder(input.first_reminder)
        first_due = chosen if chosen is not None else context.flow_started_at
        FIRST_REMINDER_AT.set(context, first_due)
        UNREADABLE_FIRST_TIME.set(context, chosen is None)
        NEXT_REMINDER_AT.set(context, first_due)
        return go_to(SendRefillReminder, input)


# dex:group group-id:reminders group-label:"Refill reminders"
# dex:explanation text:"Wait for the next due time or a stop, then send one reminder and schedule the next."
class SendRefillReminder(Step[PrescriptionFill]):
    def __init__(self, gateway: httpx.AsyncClient | None) -> None:
        self.gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=15),
        )

    def wait_for(self, context: Context, input: PrescriptionFill) -> Wait:
        if STOP_REASON.get(context):
            return Wait.skip_immediately()
        due = NEXT_REMINDER_AT.get(context)
        seconds = ceil((due - datetime.now(UTC)).total_seconds())
        if seconds <= 0:
            return Wait.skip_immediately()
        return Wait.any_of(
            Timer.by_duration(
                timedelta(seconds=seconds),
                condition_id="reminder-due",
            ),
            STOP_REQUESTED.for_one(),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PrescriptionFill
    ) -> StepDecision:
        # Execute snapshots are taken at the first attempt's dispatch. A stop
        # committed by then wins even if the Timer fired first.
        stop_reason = STOP_REASON.get(context)
        sent = REMINDERS_SENT.get(context)
        if stop_reason:
            NEXT_REMINDER_AT.delete(context)
            return graceful_complete(ReminderOutcome(stop_reason, sent))

        if self.gateway is None:
            raise RuntimeError("SMS gateway is required on the Worker")
        number = sent + 1
        reference = reminder_reference(context.flow_id, number)
        response = await self.gateway.post(
            "/sms/messages",
            json={
                "reference": reference,
                "phone_number": input.phone_number,
                "text": "It's time to refill your prescription. Reply STOP to end reminders.",
                "tag": f"{input.fill_id}:{number}",
            },
        )
        if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
            return force_fail(f"SMS gateway rejected reminder with HTTP {response.status_code}")
        response.raise_for_status()
        receipt = response.json()
        if receipt.get("reference") != reference or not receipt.get("message_id"):
            raise ValueError("SMS gateway returned an invalid receipt")

        REMINDERS_SENT.set(context, number)
        NEXT_REMINDER_AT.set(context, datetime.now(UTC) + REMINDER_INTERVAL)
        return go_to(SendRefillReminder, input)


def record_stop(context: Context, reason: str) -> RPCResult[str]:
    recorded = STOP_REASON.get(context)
    if recorded:
        return RPCResult(recorded)
    STOP_REASON.set(context, reason)
    STOP_REQUESTED.publish(context, reason)
    return RPCResult(reason)


class PrescriptionRefillFlow(Flow[PrescriptionFill]):
    def __init__(self, gateway: httpx.AsyncClient | None = None) -> None:
        self.schedule_first = ScheduleFirstReminder()
        self.send_reminder = SendRefillReminder(gateway)

    def get_steps(self) -> StepList[PrescriptionFill]:
        return StepList.start_step(self.schedule_first).other_steps(self.send_reminder)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            FIRST_REMINDER_AT,
            UNREADABLE_FIRST_TIME,
            NEXT_REMINDER_AT,
            REMINDERS_SENT,
            STOP_REASON,
            STOP_REQUESTED,
        )

    @rpc(lock_attributes=(STOP_REASON.lock(),))
    def record_refill(self, context: Context) -> RPCResult[str]:
        return record_stop(context, "refill")

    @rpc(lock_attributes=(STOP_REASON.lock(),))
    def record_sms_stop(self, context: Context) -> RPCResult[str]:
        return record_stop(context, "stop")

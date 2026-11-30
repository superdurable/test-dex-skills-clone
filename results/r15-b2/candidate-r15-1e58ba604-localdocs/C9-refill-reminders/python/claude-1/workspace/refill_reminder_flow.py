"""Refill reminder Flow: one run per prescription (Flow ID = prescription ID)."""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, Timer, Wait, go_to, graceful_complete, rpc,
)

REMINDER_INTERVAL = timedelta(days=3)
END_REASONS = ("refilled", "stop_reply")

STATUS = Attribute("status", str)  # scheduled | reminding | ended
SENT_COUNT = Attribute("sent-count", int)
TIME_UNREADABLE = Attribute("time-unreadable", bool)
RAW_FIRST_TIME = Attribute("raw-first-time", str)
FIRST_DUE_AT = Attribute("first-due-at", str)
NEXT_REMINDER_AT = Attribute("next-reminder-at", str)
LAST_SENT_AT = Attribute("last-sent-at", str)
END_REQUEST = Attribute("end-request", str)  # first of refilled / stop_reply; first one wins
ENDED_BY = Attribute("ended-by", str)  # set when the Flow has actually stopped reminding
ENDED_AT = Attribute("ended-at", str)
WAKE = Channel("wake", str)

_TIME_RE = re.compile(r"^\s*(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2}(?::\d{2})?)\s+(\S+)\s*$")


@dataclass(frozen=True)
class PrescriptionReminder:
    prescription_id: str
    phone_number: str
    first_reminder_at: str  # "2026-12-01 09:00 Europe/Berlin"
    message: str = ""


@dataclass(frozen=True)
class RemindInput:
    request: PrescriptionReminder
    occurrence: int  # 1-based number of the reminder to send next
    wait_seconds: int


def parse_local_time(text: object) -> datetime | None:
    """Return the instant (UTC) or None when the text cannot be read."""
    try:
        m = _TIME_RE.match(text)  # type: ignore[arg-type]
        if not m:
            return None
        date_s, time_s, zone = m.groups()
        if time_s.count(":") == 1:
            time_s += ":00"
        naive = datetime.strptime(f"{date_s} {time_s}", "%Y-%m-%d %H:%M:%S")
        return naive.replace(tzinfo=ZoneInfo(zone)).astimezone(timezone.utc)
    except Exception:  # unreadable in any way -> fallback, never fail
        return None


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def send_sms(reference: str, phone: str, text: str, tag: str) -> None:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    body = json.dumps(
        {"reference": reference, "phone_number": phone, "text": text, "tag": tag}
    ).encode()
    req = urllib.request.Request(
        base + "/sms/messages", data=body, headers={"Content-Type": "application/json"}
    )
    # Any error (incl. 504 timeout-after-apply) raises -> Dex retries with the SAME reference.
    with urllib.request.urlopen(req, timeout=15) as resp:
        resp.read()


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Read the chosen local time; fall back to sending right away when unreadable."
class ScheduleFirstReminder(Step[PrescriptionReminder]):
    def execute(self, context: Context, input: PrescriptionReminder) -> StepDecision:
        RAW_FIRST_TIME.set(context, input.first_reminder_at if isinstance(input.first_reminder_at, str) else "")
        due = parse_local_time(input.first_reminder_at)
        now = context.flow_started_at
        if due is None:
            TIME_UNREADABLE.set(context, True)
            due = now
        else:
            TIME_UNREADABLE.set(context, False)
        wait = max(1, int((due - now).total_seconds()))  # past times: right away
        FIRST_DUE_AT.set(context, _iso(due))
        NEXT_REMINDER_AT.set(context, _iso(max(due, now)))
        STATUS.set(context, "scheduled")
        return go_to(RemindOrEnd, RemindInput(input, 1, wait))


# dex:group group-id:wait group-label:"Wait"
# dex:explanation text:"Wait for the next reminder time or an end request, then end or send."
class RemindOrEnd(Step[RemindInput]):
    def wait_for(self, context: Context, input: RemindInput) -> Wait:
        return Wait.any_of(Timer.by_duration(timedelta(seconds=input.wait_seconds)), WAKE.for_one())

    def execute(self, context: Context, input: RemindInput) -> StepDecision:
        reason = END_REQUEST.get(context)
        if reason:
            ENDED_BY.set(context, reason)
            ENDED_AT.set(context, _iso(_now()))
            STATUS.set(context, "ended")
            NEXT_REMINDER_AT.set(context, "")
            return graceful_complete(reason)
        if not context.has_timer_fired():  # woken without an end request: wait again
            return go_to(RemindOrEnd, input)
        return go_to(SendReminder, input)


# dex:group group-id:send group-label:"Send"
# dex:explanation text:"Send one reminder by SMS under a stable reference, then schedule the next."
class SendReminder(Step[RemindInput]):
    def execute(self, context: Context, input: RemindInput) -> StepDecision:
        if END_REQUEST.get(context):  # ended meanwhile: do not send
            return go_to(RemindOrEnd, RemindInput(input.request, input.occurrence, 1))
        req = input.request
        text = req.message or f"Time to refill your prescription {req.prescription_id}."
        reference = f"{req.prescription_id}-reminder-{input.occurrence}"
        send_sms(reference, req.phone_number, text, f"{req.prescription_id}#{input.occurrence}")
        now = _now()
        SENT_COUNT.set(context, input.occurrence)  # occurrence n sent => n reminders sent
        LAST_SENT_AT.set(context, _iso(now))
        NEXT_REMINDER_AT.set(context, _iso(now + REMINDER_INTERVAL))
        STATUS.set(context, "reminding")
        return go_to(
            RemindOrEnd,
            RemindInput(req, input.occurrence + 1, int(REMINDER_INTERVAL.total_seconds())),
        )


class RefillReminderFlow(Flow[PrescriptionReminder]):
    def __init__(self) -> None:
        self.schedule = ScheduleFirstReminder()
        self.remind_or_end = RemindOrEnd()
        self.send = SendReminder()

    def get_steps(self) -> StepList[PrescriptionReminder]:
        return StepList.start_step(self.schedule).other_steps(self.remind_or_end, self.send)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, SENT_COUNT, TIME_UNREADABLE, RAW_FIRST_TIME, FIRST_DUE_AT, NEXT_REMINDER_AT,
            LAST_SENT_AT, END_REQUEST, ENDED_BY, ENDED_AT, WAKE,
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(END_REQUEST.lock(),))
    def end_reminders(self, context: Context, reason: str) -> RPCResult[str]:
        """Record the first end reason (refilled or stop_reply) and wake the waiting Step."""
        if reason not in END_REASONS:
            raise ValueError(f"reason must be one of {END_REASONS}")
        existing = END_REQUEST.get(context)
        if existing:
            return RPCResult(existing)
        END_REQUEST.set(context, reason)
        WAKE.publish(context, reason)
        return RPCResult(reason)

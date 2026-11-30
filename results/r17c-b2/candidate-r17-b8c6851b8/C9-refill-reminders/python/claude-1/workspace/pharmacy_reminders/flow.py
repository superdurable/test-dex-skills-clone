"""Prescription refill reminder Flow."""
from __future__ import annotations

import asyncio
import json
import math
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

INTERVAL = timedelta(days=3)
REFILLED = "refilled"
STOPPED = "patient_stopped"

_TIME_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s+(\S+)$")


@dataclass(frozen=True)
class ReminderRequest:
    phone_number: str
    first_reminder: str  # "2026-12-01 09:00 Europe/Berlin"
    text: str = "Time to refill your prescription."


@dataclass(frozen=True)
class Occurrence:
    number: int          # 0 = first reminder
    first_due_epoch: int  # UTC epoch seconds of reminder 0
    phone_number: str = ""
    text: str = ""


SENT_COUNT = Attribute("sent-count", int)
STOP_REASON = Attribute("stop-reason", str)          # "" until ended: refilled | patient_stopped
TIME_STATUS = Attribute("time-status", str)          # "ok" | "unreadable"
TIME_NOTE = Attribute("time-note", str)              # the raw text when unreadable
FIRST_DUE = Attribute("first-due-epoch", int)
LAST_SENT = Attribute("last-sent-message-id", str)
STOP_SIGNAL = Channel("stop-signal", str)


def parse_local_time(text: str) -> datetime | None:
    """Return an aware UTC datetime, or None when unreadable."""
    try:
        m = _TIME_RE.match(text.strip())
        if not m:
            return None
        y, mo, d, h, mi, s, zone = m.groups()
        local = datetime(int(y), int(mo), int(d), int(h), int(mi), int(s or 0),
                         tzinfo=ZoneInfo(zone))
        return local.astimezone(timezone.utc)
    except Exception:  # bad date, unknown zone, odd characters
        return None


def _post_sms(reference: str, phone: str, text: str, tag: str) -> str:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    body = json.dumps({"reference": reference, "phone_number": phone, "text": text, "tag": tag}).encode()
    req = urllib.request.Request(base + "/sms/messages", data=body,
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read())["message_id"]


class Schedule(Step[ReminderRequest]):
    """Reads the pharmacy's time; unreadable means: send now."""

    def execute(self, context: Context, input: ReminderRequest) -> StepDecision:
        due = parse_local_time(input.first_reminder)
        if due is None:
            TIME_STATUS.set(context, "unreadable")
            TIME_NOTE.set(context, input.first_reminder)
            due = context.flow_started_at
        else:
            TIME_STATUS.set(context, "ok")
        epoch = int(due.timestamp())
        FIRST_DUE.set(context, epoch)
        SENT_COUNT.set(context, 0)
        return go_to(Decide, Occurrence(0, epoch, input.phone_number, input.text))


class Decide(Step[Occurrence]):
    """Waits for the due time or a stop. Under the lock it decides whether to send."""

    def wait_for(self, context: Context, input: Occurrence) -> Wait:
        due = input.first_due_epoch + int(INTERVAL.total_seconds()) * input.number
        now = datetime.now(timezone.utc).timestamp()
        delay = max(1, math.ceil(due - now))
        return Wait.any_of(STOP_SIGNAL.for_one(), Timer.by_duration(timedelta(seconds=delay)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP_REASON.lock(),))

    def execute(self, context: Context, input: Occurrence) -> StepDecision:
        reason = STOP_REASON.get(context)
        if reason:
            return graceful_complete(reason)
        if not context.has_timer_fired():
            # woke on a stop message but no reason recorded: cannot happen; wait again
            return go_to(Decide, input)
        return go_to(SendReminder, input)


class SendReminder(Step[Occurrence]):
    """Unlocked: the SMS call. The reference makes repeats harmless."""

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Occurrence
    ) -> StepDecision:
        reference = f"{context.flow_id}:reminder:{input.number}"
        message_id = await asyncio.to_thread(
            _post_sms, reference, input.phone_number, input.text, reference)
        SENT_COUNT.set(context, input.number + 1)  # reminders are sent strictly in order
        LAST_SENT.set(context, message_id)
        return go_to(Decide, Occurrence(input.number + 1, input.first_due_epoch, input.phone_number, input.text))


class PrescriptionReminderFlow(Flow[ReminderRequest]):
    def __init__(self) -> None:
        self.schedule = Schedule()
        self.decide = Decide()
        self.send = SendReminder()

    def get_steps(self) -> StepList[ReminderRequest]:
        return StepList.start_step(self.schedule).other_steps(self.decide, self.send)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SENT_COUNT, STOP_REASON, TIME_STATUS, TIME_NOTE,
                                    FIRST_DUE, LAST_SENT, STOP_SIGNAL)

    def _end(self, context: Context, reason: str) -> RPCResult[str]:
        current = STOP_REASON.get(context)
        if current:  # first ending wins; the pharmacist sees only that one
            return RPCResult(current)
        STOP_REASON.set(context, reason)
        STOP_SIGNAL.publish(context, reason)
        return RPCResult(reason)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STOP_REASON.lock(),))
    def prescription_refilled(self, context: Context) -> RPCResult[str]:
        return self._end(context, REFILLED)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STOP_REASON.lock(),))
    def patient_replied_stop(self, context: Context) -> RPCResult[str]:
        return self._end(context, STOPPED)

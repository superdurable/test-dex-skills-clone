"""Refill-reminder Flow for one prescription (Flow ID = prescription ID)."""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepOptions, Timer, Wait, RetryPolicy, go_to,
    graceful_complete, rpc,
)
from datetime import timedelta as _td

INTERVAL = timedelta(days=3)
STOP_BY_REFILL = "REFILLED"
STOP_BY_PATIENT = "PATIENT_STOP"

_TIME_RE = re.compile(r"^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s+(\S+)\s*$")


@dataclass(frozen=True)
class PrescriptionStart:
    prescription_id: str
    phone_number: str
    first_reminder: str  # "2026-12-01 09:00 Europe/Berlin" as entered by the pharmacy
    drug_name: str = "your prescription"


@dataclass(frozen=True)
class Occurrence:
    n: int  # reminder index, 0 = first
    not_before: float = 0.0  # epoch seconds: earliest send time (used for retry pacing)
    failures: int = 0


# --- durable state (what pharmacists read) ---
STATUS = Attribute("status", str)  # SCHEDULED | REFILLED | PATIENT_STOP
STOP_REASON = Attribute("stop-reason", str)  # who ended the reminders; first one wins
SENT_COUNT = Attribute("sent-count", int)  # reminders confirmed sent
TIME_UNREADABLE = Attribute("chosen-time-unreadable", bool)
CHOSEN_TIME_TEXT = Attribute("chosen-time-text", str)
ANCHOR_EPOCH = Attribute("anchor-epoch", float)  # when reminder 0 is due
NEXT_DUE_EPOCH = Attribute("next-due-epoch", float)
LAST_SENT_EPOCH = Attribute("last-sent-epoch", float)
UNCONFIRMED = Attribute("unconfirmed-reminder", int)  # reminder whose send outcome is unknown (timeout)
LAST_ERROR = Attribute("last-send-error", str)
PHONE = Attribute("phone", str)
DRUG = Attribute("drug", str)
STOP_SIGNAL = Channel("stop-signal", str)  # wakes the waiting Step; the reason is in STOP_REASON


def parse_chosen_time(text: object) -> Optional[datetime]:
    """Return an aware UTC datetime, or None if the text cannot be read."""
    try:
        if not isinstance(text, str):
            return None
        m = _TIME_RE.match(text)
        if not m:
            return None
        y, mo, d, h, mi, s, zone = m.groups()
        if not 2000 <= int(y) <= 2100:
            return None
        local = datetime(int(y), int(mo), int(d), int(h), int(mi), int(s or 0), tzinfo=ZoneInfo(zone))
        return local.astimezone(timezone.utc)
    except Exception:
        return None


def _gateway_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/sms/messages"


def send_sms(reference: str, phone: str, text: str, tag: str) -> None:
    body = json.dumps({"reference": reference, "phone_number": phone, "text": text, "tag": tag}).encode()
    req = urllib.request.Request(_gateway_url(), data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        resp.read()


class Schedule(Step[PrescriptionStart]):
    """Reads the pharmacy's text once, records the schedule. Never fails on bad input."""

    def execute(self, context: Context, input: PrescriptionStart) -> StepDecision:
        started = context.flow_started_at.timestamp()
        chosen = parse_chosen_time(getattr(input, "first_reminder", None))
        if chosen is None:
            TIME_UNREADABLE.set(context, True)
            anchor = started  # send right away
        else:
            TIME_UNREADABLE.set(context, False)
            anchor = max(chosen.timestamp(), started)  # a time already past means: send right away
        CHOSEN_TIME_TEXT.set(context, str(getattr(input, "first_reminder", None)))
        PHONE.set(context, str(input.phone_number))
        DRUG.set(context, str(getattr(input, "drug_name", "") or "your prescription"))
        ANCHOR_EPOCH.set(context, anchor)
        NEXT_DUE_EPOCH.set(context, anchor)
        SENT_COUNT.set(context, 0)
        STATUS.set(context, "SCHEDULED")
        return go_to(Remind, Occurrence(0))


class Remind(Step[Occurrence]):
    """Waits for the due time or a stop; then sends reminder n exactly once (stable reference)."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=3))

    def wait_for(self, context: Context, input: Occurrence) -> Wait:
        anchor = ANCHOR_EPOCH.get(context)
        due = max(anchor + input.n * INTERVAL.total_seconds(), input.not_before)
        delay = max(1, int(due - datetime.now(timezone.utc).timestamp() + 0.999))
        return Wait.any_of(STOP_SIGNAL.for_one(), Timer.by_duration(timedelta(seconds=delay)))

    def execute(self, context: Context, input: Occurrence) -> StepDecision:
        # A stop committed before this attempt started is visible in the snapshot.
        # Retries of a failed send come back through a new Execute (fresh snapshot), see below.
        reason = STOP_REASON.get(context)
        if reason:
            STATUS.set(context, reason)
            return graceful_complete(reason)
        n = input.n
        flow_id = context.flow_id
        reference = f"{flow_id}:reminder:{n}"
        phone = PHONE.get(context)
        drug = DRUG.get(context) or "your prescription"
        text = f"Reminder: it is time to refill {drug}. Reply STOP to stop these reminders."
        try:
            send_sms(reference, phone, text, tag=f"{flow_id}#{n}")
        except Exception as e:  # timeout may have happened after sending; same reference is safe to repeat
            LAST_ERROR.set(context, f"reminder {n}: {type(e).__name__}: {e}"[:300])
            UNCONFIRMED.set(context, n)
            failures = input.failures + 1
            pause = min(2 ** min(failures, 12), 3600)
            now = datetime.now(timezone.utc).timestamp()
            # New Execute => fresh snapshot, so a stop that arrived meanwhile is honoured.
            return go_to(Remind, Occurrence(n, now + pause, failures))
        sent = (SENT_COUNT.get(context) or 0) + 1
        SENT_COUNT.set(context, sent)
        LAST_SENT_EPOCH.set(context, datetime.now(timezone.utc).timestamp())
        UNCONFIRMED.delete(context)
        LAST_ERROR.delete(context)
        nxt = ANCHOR_EPOCH.get(context) + (n + 1) * INTERVAL.total_seconds()
        NEXT_DUE_EPOCH.set(context, nxt)
        return go_to(Remind, Occurrence(n + 1))


class RefillReminderFlow(Flow[PrescriptionStart]):
    def __init__(self) -> None:
        self.schedule = Schedule()
        self.remind = Remind()

    def get_steps(self) -> StepList[PrescriptionStart]:
        return StepList.start_step(self.schedule).other_steps(self.remind)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, STOP_REASON, SENT_COUNT, TIME_UNREADABLE, CHOSEN_TIME_TEXT, ANCHOR_EPOCH,
            NEXT_DUE_EPOCH, LAST_SENT_EPOCH, UNCONFIRMED, LAST_ERROR, PHONE, DRUG, STOP_SIGNAL,
        )

    def _end(self, context: Context, reason: str) -> RPCResult[str]:
        existing = STOP_REASON.get(context)
        if existing:  # first ending wins; later ones change nothing
            return RPCResult(existing)
        STOP_REASON.set(context, reason)
        STATUS.set(context, reason)
        STOP_SIGNAL.publish(context, reason)
        return RPCResult(reason)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STOP_REASON.lock(),))
    def record_refill(self, context: Context) -> RPCResult[str]:
        return self._end(context, STOP_BY_REFILL)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STOP_REASON.lock(),))
    def record_stop_reply(self, context: Context) -> RPCResult[str]:
        return self._end(context, STOP_BY_PATIENT)

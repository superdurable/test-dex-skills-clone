"""Shared payload types and business configuration."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from datetime import timedelta
from enum import Enum


@dataclass(frozen=True)
class AccountPolicy:
    """Business limits of the vendor accounts."""

    account_count: int = 4
    max_running: int = 25
    max_waiting: int = 500


# Business delays (durable Timers, never wall-clock reads).
REOFFER_DELAY = timedelta(minutes=5)
RECONCILE_INTERVAL = timedelta(minutes=10)


def account_id_for_customer(customer_id: str, account_count: int) -> str:
    """All documents of one customer always map to the same account.

    A stable digest, not Python's per-process salted hash().
    """
    digest = hashlib.sha256(customer_id.encode("utf-8")).digest()
    index = int.from_bytes(digest[:8], "big") % account_count
    return f"vendor-account-{index}"


def all_account_ids(policy: AccountPolicy) -> list[str]:
    return [f"vendor-account-{i}" for i in range(policy.account_count)]


# ---- translation job ------------------------------------------------------


@dataclass(frozen=True)
class TranslationRequest:
    customer_id: str
    document_id: str
    source_language: str
    target_language: str
    document_text: str


@dataclass(frozen=True)
class DocumentAtAccount:
    account_id: str
    request: TranslationRequest


@dataclass(frozen=True)
class TranslationResult:
    succeeded: bool
    translated_text: str = ""
    detail: str = ""


@dataclass(frozen=True)
class TranslationOutcome:
    account_id: str
    result: TranslationResult


class JobStatus(str, Enum):
    OFFERING = "offering"  # being offered to its account (or waiting to be re-offered)
    WAITING = "waiting"  # in the account's waiting list
    TRANSLATING = "translating"
    DONE = "done"
    FAILED = "failed"


# ---- vendor account -------------------------------------------------------


@dataclass(frozen=True)
class AccountRef:
    account_id: str


@dataclass(frozen=True)
class AccountLimits:
    max_running: int
    max_waiting: int


@dataclass(frozen=True)
class Notice:
    """A decision the account still has to deliver to a translation job."""

    job_id: str
    decision: str  # DECISION_START or DECISION_RETURN


DECISION_START = "start"
DECISION_RETURN = "return"


@dataclass(frozen=True)
class AccountLedger:
    waiting: list[str] = field(default_factory=list)
    running: list[str] = field(default_factory=list)
    outbox: list[Notice] = field(default_factory=list)
    closing: bool = False


@dataclass(frozen=True)
class AccountChange:
    account_id: str
    gone_jobs: list[str] = field(default_factory=list)
    delivered: list[Notice] = field(default_factory=list)


class OfferOutcome(str, Enum):
    ACCEPTED = "accepted"
    FULL = "full"  # waiting list is full: refused
    CLOSING = "closing"  # intake closed: refused


# ---- read models ----------------------------------------------------------


@dataclass(frozen=True)
class AccountLoad:
    account_id: str
    state: str  # "open", "closing" or "closed"
    waiting: int
    running: int


@dataclass(frozen=True)
class TranslationView:
    translation_number: str
    flow_status: str
    job_status: str
    account_id: str
    result: TranslationResult | None

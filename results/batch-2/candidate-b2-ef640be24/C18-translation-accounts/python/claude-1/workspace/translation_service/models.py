"""Shared business types and constants of the translation service."""

import hashlib
from dataclasses import dataclass, field

VENDOR_ACCOUNT_COUNT = 4
MAX_RUNNING_PER_ACCOUNT = 25
MAX_WAITING_PER_ACCOUNT = 500
RECENT_FINISHED_LIMIT = 200

REFUSED_WAITING_LIST_FULL = "waiting-list-full"
REFUSED_INTAKE_CLOSED = "intake-closed"


def account_for_customer(customer_id: str) -> str:
    """All documents of one customer go to the same account (glossaries are per account).

    A stable digest is used on purpose: Python's built-in hash() changes per process.
    """
    digest = hashlib.sha256(customer_id.encode("utf-8")).digest()
    return str(int.from_bytes(digest[:8], "big") % VENDOR_ACCOUNT_COUNT + 1)


def account_flow_id(account_id: str) -> str:
    return f"vendor-account-{account_id}"


def translation_flow_id(submission_id: str) -> str:
    """The translation number: the Flow ID operators use to look up, retry, and stop a job."""
    return f"translation-{submission_id}"


@dataclass(frozen=True)
class SubmissionRequest:
    submission_id: str
    customer_id: str
    document_id: str
    source_language: str
    target_language: str


@dataclass(frozen=True)
class TranslationRequest:
    translation_id: str
    submission_id: str
    customer_id: str
    account_id: str
    document_id: str
    source_language: str
    target_language: str


@dataclass(frozen=True)
class OfferResult:
    accepted: bool
    refusal_reason: str = ""


@dataclass(frozen=True)
class SubmissionResult:
    translation_id: str
    account_id: str


@dataclass(frozen=True)
class TranslationOutcome:
    translation_id: str
    translated_document_ref: str


@dataclass(frozen=True)
class AccountStart:
    account_id: str


@dataclass(frozen=True)
class AccountState:
    """Small, bounded state of one vendor account (at most 25 running ids)."""

    closed: bool = False
    waiting: int = 0
    running: list[str] = field(default_factory=list)
    recent_finished: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CloseIntakeResult:
    was_open: bool
    running: int
    waiting: int


@dataclass(frozen=True)
class AccountClosed:
    account_id: str


@dataclass(frozen=True)
class AccountLoad:
    account_id: str
    waiting: int
    translating: int
    intake_closed: bool

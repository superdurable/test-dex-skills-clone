from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TranslationRequest:
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str
    account: str


@dataclass(frozen=True)
class QueueEntry:
    """A document waiting in an account: the job run that must be granted a slot."""

    submission_number: str
    job_run_id: str


@dataclass(frozen=True)
class AdmitReply:
    accepted: bool
    reason: str = ""  # "closing" | "full" when refused
    account_run_id: str = ""


@dataclass(frozen=True)
class AccountStart:
    account: str


@dataclass(frozen=True)
class TranslationResult:
    submission_number: str
    vendor_job_id: str
    status: str


@dataclass(frozen=True)
class AccountStatus:
    account: str
    state: str  # "open" | "closing" | "shut_down"
    waiting: int
    running: int


@dataclass(frozen=True)
class SlotWork:
    """A queue entry that one of an account's translation slots (workers) holds."""

    entry: QueueEntry
    worker: int

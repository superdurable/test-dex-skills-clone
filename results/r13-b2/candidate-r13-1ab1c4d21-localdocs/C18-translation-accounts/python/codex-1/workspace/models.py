from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256

from dex import RetryPolicy
import grpc


ACCOUNTS = ("account-1", "account-2", "account-3", "account-4")
MAX_RUNNING = 25
MAX_WAITING = 500
VENDOR_DEADLINE = timedelta(hours=6, minutes=1)
COORDINATION_RETRY = RetryPolicy(total_duration=timedelta(days=365))
TRANSIENT_CODES = {
    grpc.StatusCode.ABORTED,
    grpc.StatusCode.CANCELLED,
    grpc.StatusCode.DEADLINE_EXCEEDED,
    grpc.StatusCode.RESOURCE_EXHAUSTED,
    grpc.StatusCode.UNAVAILABLE,
}


def account_for(customer_id: str) -> str:
    digest = sha256(customer_id.encode()).digest()
    return ACCOUNTS[int.from_bytes(digest, "big") % len(ACCOUNTS)]


@dataclass(frozen=True)
class Document:
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str
    account: str


@dataclass(frozen=True)
class JobRun:
    translation_number: str
    run_id: str


@dataclass(frozen=True)
class Admission:
    phase: str
    account_run_id: str | None = None


@dataclass(frozen=True)
class Outcome:
    status: str
    vendor_job_id: str | None = None
    error: str | None = None

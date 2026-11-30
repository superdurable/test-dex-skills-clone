from dataclasses import dataclass, field
from datetime import timedelta
from hashlib import sha256

ACCOUNTS = ("account-1", "account-2", "account-3", "account-4")
MAX_RUNNING = 25
MAX_WAITING = 500
VENDOR_WINDOW = timedelta(hours=6)
POLL_INTERVAL = timedelta(seconds=2)
DEX_CALL_SECONDS = 20


def customer_account(customer_id: str) -> str:
    digest = sha256(customer_id.encode("utf-8")).digest()
    return ACCOUNTS[int.from_bytes(digest, "big") % len(ACCOUNTS)]


def account_flow_id(account: str) -> str:
    return f"intake-{account}"


@dataclass(frozen=True)
class Document:
    submission_number: str
    translation_number: str
    account: str
    customer_id: str
    document_name: str
    target_language: str


@dataclass(frozen=True)
class Delivery:
    delivery_id: str
    document: Document
    previous_run_id: str = ""


@dataclass(frozen=True)
class AccountState:
    intake: str = "closed"
    waiting: list[Delivery] = field(default_factory=list)
    running: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class AccountView:
    account: str
    intake: str
    waiting: int
    running: int


@dataclass(frozen=True)
class TranslationResult:
    status: str
    vendor_job_id: str = ""
    error: str = ""

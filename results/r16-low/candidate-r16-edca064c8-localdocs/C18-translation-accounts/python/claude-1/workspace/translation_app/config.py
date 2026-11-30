"""Tunable settings. Business limits are fixed by the task; timings can be overridden by env."""
import hashlib
import os

ACCOUNT_COUNT = 4
MAX_RUNNING_PER_ACCOUNT = 25
MAX_WAITING_PER_ACCOUNT = 500


def _seconds(name: str, default: int) -> int:
    return max(1, int(os.environ.get(name, default)))


# How long a refused / busy submission waits before it offers the document again.
REFUSED_RETRY_SECONDS = _seconds("TRANSLATION_REFUSED_RETRY_SECONDS", 30)
# Short wait used for lock conflicts and while an account is being (re)opened.
BUSY_RETRY_SECONDS = _seconds("TRANSLATION_BUSY_RETRY_SECONDS", 2)
# How often an account looks at a running translation job's status.
JOB_POLL_SECONDS = _seconds("TRANSLATION_JOB_POLL_SECONDS", 15)


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def vendor_base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def account_names() -> list[str]:
    return [f"vendor-account-{i}" for i in range(1, ACCOUNT_COUNT + 1)]


def account_for_customer(customer_id: str) -> str:
    """Stable (process independent) customer -> account mapping: all documents of a customer share an account."""
    digest = hashlib.sha256(customer_id.encode("utf-8")).digest()
    return account_names()[int.from_bytes(digest[:8], "big") % ACCOUNT_COUNT]


def account_flow_id(account: str) -> str:
    return account  # one long-lived Flow per vendor account


def translation_number(submission_number: str) -> str:
    return "TR-" + submission_number

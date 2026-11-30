"""Business constants and tunables."""
from __future__ import annotations

import hashlib
import os

ACCOUNT_COUNT = 4
MAX_RUNNING_PER_ACCOUNT = 25
MAX_WAITING_PER_ACCOUNT = 500
ACCOUNT_FLOW_PREFIX = "vendor-account-"

# Vendor answers within 6 hours; allow a margin for the HTTP call and the attempt.
VENDOR_CALL_TIMEOUT_SECONDS = int(os.environ.get("VENDOR_CALL_TIMEOUT_SECONDS", 6 * 3600 + 1800))
TRANSLATE_METHOD_TIMEOUT_SECONDS = VENDOR_CALL_TIMEOUT_SECONDS + 1800
TRANSLATE_RETRY_TOTAL_SECONDS = int(os.environ.get("TRANSLATE_RETRY_TOTAL_SECONDS", 48 * 3600))

# Durable timers (whole seconds).
OFFER_RETRY_SECONDS = int(os.environ.get("OFFER_RETRY_SECONDS", 30))
MONITOR_POLL_SECONDS = int(os.environ.get("MONITOR_POLL_SECONDS", 30))
QUEUE_CHECK_SECONDS = int(os.environ.get("QUEUE_CHECK_SECONDS", 300))


def account_names() -> list[str]:
    return [f"{ACCOUNT_FLOW_PREFIX}{i}" for i in range(1, ACCOUNT_COUNT + 1)]


def account_for_customer(customer_id: str) -> str:
    """All documents of one customer go to one account (stable across processes)."""
    digest = hashlib.sha256(customer_id.encode("utf-8")).digest()
    return account_names()[int.from_bytes(digest[:8], "big") % ACCOUNT_COUNT]

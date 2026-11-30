"""Settings. Business limits are fixed by the requirements; timings are tunable by env."""
import hashlib
import os

ACCOUNT_COUNT = 4          # vendor accounts we hold
MAX_RUNNING = 25           # translations running at once per account
MAX_WAITING = 500          # waiting documents per account; beyond this the account refuses
RETRY_SECONDS = int(os.environ.get("TRANSLATION_RETRY_SECONDS", "10"))     # re-offer a refused document
REOFFER_HOLD_SECONDS = int(os.environ.get("TRANSLATION_REOFFER_HOLD_SECONDS", "30"))  # docs returned by a closed intake
POLL_SECONDS = int(os.environ.get("TRANSLATION_POLL_SECONDS", "5"))        # check whether a running job ended
DEX_SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
VENDOR_URL = os.environ.get("DEX_TEST_SERVICES_URL", "")


def account_index(customer_id: str) -> int:
    """All documents of one customer always map to the same account."""
    digest = hashlib.sha256(customer_id.encode()).digest()
    return int.from_bytes(digest[:8], "big") % ACCOUNT_COUNT


def account_name(index: int) -> str:
    return f"acct-{index}"


def account_flow_id(index: int) -> str:
    return f"vendor-account-{index}"


def submission_flow_id(number: str) -> str:
    return f"submit-{number}"

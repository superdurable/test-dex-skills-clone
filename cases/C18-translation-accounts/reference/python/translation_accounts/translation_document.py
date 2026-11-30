"""The document a customer submits, and the one place that picks its vendor account."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TranslationDocument:
    # The submission number the customer got; it is also the submission Flow ID.
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str


@dataclass(frozen=True)
class TranslatedDocument:
    submission_number: str
    vendor_job_id: str


@dataclass(frozen=True)
class VendorAccountLoad:
    waiting_documents: int
    translations_in_progress: int
    intake_closed: bool


# The fixed, ordered account set. Changing its size or order remaps customers.
VENDOR_ACCOUNT_FLOW_IDS: tuple[str, ...] = (
    "vendor-account-0",
    "vendor-account-1",
    "vendor-account-2",
    "vendor-account-3",
)


def choose_vendor_account_flow_id(customer_id: str) -> str:
    """Picks the account by a stable FNV-1a hash of the customer ID, so glossaries stay with one account."""
    hash_value = 2_166_136_261
    for byte in customer_id.encode("utf-8"):
        hash_value ^= byte
        hash_value = hash_value * 16_777_619 & 0xFFFFFFFF
    return VENDOR_ACCOUNT_FLOW_IDS[hash_value % len(VENDOR_ACCOUNT_FLOW_IDS)]

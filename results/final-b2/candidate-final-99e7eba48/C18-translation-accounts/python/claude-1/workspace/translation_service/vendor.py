"""Stand-in for the external vendor translation service: fixed results only."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from .models import TranslationRequest


@dataclass(frozen=True)
class VendorTicket:
    vendor_job_ref: str


@dataclass(frozen=True)
class VendorProgress:
    done: bool
    translated_text: str = ""


class VendorService(Protocol):
    async def submit_translation(
        self, account_id: str, translation_number: str, request: TranslationRequest
    ) -> VendorTicket: ...

    async def get_translation_progress(
        self, account_id: str, ticket: VendorTicket
    ) -> VendorProgress: ...


class FixedResultVendor:
    """Always accepts, and always reports the translation as finished."""

    async def submit_translation(
        self, account_id: str, translation_number: str, request: TranslationRequest
    ) -> VendorTicket:
        # A real vendor call must be idempotent on translation_number.
        return VendorTicket(vendor_job_ref=f"{account_id}/{translation_number}")

    async def get_translation_progress(
        self, account_id: str, ticket: VendorTicket
    ) -> VendorProgress:
        return VendorProgress(done=True, translated_text="[translated] fixed vendor result")

"""Stand-in for the external translation vendor: fixed results, no network."""

from dataclasses import dataclass
from enum import Enum

from translation_service.models import TranslationRequest


class VendorState(Enum):
    RUNNING = "running"
    DONE = "done"


@dataclass(frozen=True)
class VendorStatus:
    state: VendorState
    translated_document_ref: str = ""


class VendorService:
    """Replace with the real vendor client. Both calls must be idempotent per translation."""

    async def start_translation(self, request: TranslationRequest) -> str:
        return f"vendor-{request.account_id}-{request.translation_id}"

    async def get_translation_status(self, account_id: str, vendor_job_id: str) -> VendorStatus:
        return VendorStatus(VendorState.DONE, f"translated://{account_id}/{vendor_job_id}")

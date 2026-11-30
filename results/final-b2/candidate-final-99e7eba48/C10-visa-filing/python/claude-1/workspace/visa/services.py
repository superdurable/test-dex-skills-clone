"""Stand-ins for the external services. Each returns a fixed result.

Replace the bodies with real portal / notification clients; the Flow only
depends on these signatures.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class PortalSubmission:
    application_number: str
    traveler_name: str
    passport_number: str
    document_references: list[str]


class ConsulatePortal:
    async def submit_application(self, reference: str, submission: PortalSubmission) -> str:
        """Idempotent on `reference`: repeats return the same case number."""
        return f"CASE-{reference}"

    async def lookup_check_status(self, case_number: str) -> str:
        """One of: received, in review, approved, refused."""
        return "approved"

    async def withdraw_case(self, reference: str, case_number: str) -> None:
        """Idempotent on `reference`."""


class Notifier:
    async def notify_staff(self, idempotency_key: str, application_number: str, message: str) -> None:
        pass

    async def notify_traveler(self, idempotency_key: str, email: str, message: str) -> None:
        pass

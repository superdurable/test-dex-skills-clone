"""Stand-ins for external services. They return fixed results and call nothing real."""

from __future__ import annotations


class PayrollService:
    """Fake payroll. Like the real one, it treats a repeated reference as one payment."""

    async def reimburse(self, reference: str, employee: str, amount_cents: int) -> str:
        return f"PAY-{reference}"

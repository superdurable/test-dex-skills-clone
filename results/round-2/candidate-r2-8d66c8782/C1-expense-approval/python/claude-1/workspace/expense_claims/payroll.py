"""Stand-in for the external payroll service.

The real service accepts a caller-chosen reference and treats repeated calls
with the same reference as one payment. This stub returns a fixed result.
It can be replaced by a real client with the same ``pay`` signature.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class PayrollReceipt:
    payment_number: str


class PayrollService:
    async def pay(self, reference: str, employee: str, amount_cents: int) -> PayrollReceipt:
        # Fixed result; a repeated reference yields the same payment number.
        return PayrollReceipt(payment_number="PAY-000123")

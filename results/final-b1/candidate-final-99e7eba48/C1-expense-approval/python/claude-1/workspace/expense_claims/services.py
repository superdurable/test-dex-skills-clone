"""Stand-ins for external services: they return fixed results and call nothing real."""

from dataclasses import dataclass


@dataclass(frozen=True)
class PayrollReceipt:
    payment_number: str


class PayrollService:
    """Fake payroll. A real one treats repeated calls with one reference as one payment.

    The fixed result derives the payment number from the reference, which mimics
    that behavior. Tests subclass it to simulate outages and timeouts after paying.
    """

    def reimburse(self, reference: str, employee: str, amount_cents: int) -> PayrollReceipt:
        return PayrollReceipt(payment_number=f"PAY-{reference}")

"""Stand-in for the external payroll service.

The real service accepts a caller-chosen reference and treats repeated calls with
the same reference as one payment. This stub returns a fixed, reference-derived
result and never calls anything.
"""

from dataclasses import dataclass


class PayrollUnavailableError(Exception):
    """Raised by a real client when payroll is down or the call timed out."""


@dataclass(frozen=True)
class PayrollPayment:
    payment_number: str


def pay_employee(reference: str, employee: str, amount_cents: int) -> PayrollPayment:
    """Idempotent by `reference`: the same reference always yields the same payment."""
    return PayrollPayment(payment_number=f"PAY-{reference}")

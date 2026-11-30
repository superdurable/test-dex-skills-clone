"""Stand-ins for external services: fixed results, no network."""
from typing import Callable

# payroll(reference, employee, amount_cents) -> payroll payment number.
# The real service treats a repeated reference as one payment and may time out
# after paying, or be down for hours; callers must retry with the same reference.
PayrollService = Callable[[str, str, int], str]


def fake_payroll(reference: str, employee: str, amount_cents: int) -> str:
    return "PAY-0001"

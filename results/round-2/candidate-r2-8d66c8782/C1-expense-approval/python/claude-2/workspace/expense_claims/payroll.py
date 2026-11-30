"""Payroll service boundary. The real service is replaced by a fixed-result stub."""

from datetime import timedelta
from typing import Protocol


class PayrollService(Protocol):
    def reimburse(
        self,
        *,
        reference: str,
        employee: str,
        amount_cents: int,
        description: str,
        timeout: timedelta,
    ) -> str:
        """Pay once per reference; repeated calls with one reference are one payment.

        Returns the payroll payment number. Raises on timeout or outage.
        """
        ...


class FixedResultPayroll:
    """Stand-in for the payroll service: always succeeds with a fixed payment number."""

    def reimburse(
        self,
        *,
        reference: str,
        employee: str,
        amount_cents: int,
        description: str,
        timeout: timedelta,
    ) -> str:
        return "PAY-100200"

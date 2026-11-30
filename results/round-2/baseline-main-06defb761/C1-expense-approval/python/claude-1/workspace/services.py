"""Stand-ins for external services. They return fixed results and call nothing real."""

FIXED_PAYROLL_PAYMENT_NUMBER = "PAYROLL-PAYMENT-1001"


def pay_through_payroll(reference: str, employee: str, amount_cents: int) -> str:
    """Fake payroll service.

    The real service treats repeated calls with the same `reference` as one
    payment, may time out after paying, and may be down for hours. This fake
    always succeeds and returns a fixed payment number.
    """
    return FIXED_PAYROLL_PAYMENT_NUMBER

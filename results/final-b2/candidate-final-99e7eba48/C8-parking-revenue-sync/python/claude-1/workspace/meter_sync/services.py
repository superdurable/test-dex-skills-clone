"""Stand-ins for the external services. They return fixed results; nothing is called for real."""

from __future__ import annotations

import os


class LedgerRejectedError(Exception):
    """The treasury ledger refused a booking."""


class ParkingTakings:
    """Parking department system: takings collected since the previous export."""

    def sum_takings_since_previous_export(self, export_number: int) -> int:
        # Fixed result, in cents. Idempotent per export number.
        return 125_000


class TreasuryLedger:
    """Treasury ledger. Repeated bookings with the same reference count as one.

    Exports listed in `rejected_exports` (or in the env var DEMO_LEDGER_REJECT,
    for example "3,7") are rejected, to demonstrate the failure path. Clear the
    set to simulate "the problem was fixed".
    """

    def __init__(self, rejected_exports: set[int] | None = None) -> None:
        if rejected_exports is None:
            raw = os.environ.get("DEMO_LEDGER_REJECT", "")
            rejected_exports = {int(p) for p in raw.split(",") if p.strip()}
        self.rejected_exports = rejected_exports
        self.booked: dict[str, int] = {}

    def book(self, reference: str, amount_cents: int) -> None:
        number = int(reference.rsplit(":", 1)[1])
        if number in self.rejected_exports:
            raise LedgerRejectedError(
                f"ledger rejected export {number}: account period is locked"
            )
        self.booked.setdefault(reference, amount_cents)

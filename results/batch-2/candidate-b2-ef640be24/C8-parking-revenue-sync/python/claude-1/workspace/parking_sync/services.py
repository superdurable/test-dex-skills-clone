"""Stand-ins for the external services. They return fixed results; no network."""

from dataclasses import dataclass


class LedgerRejectedError(Exception):
    """The treasury ledger rejected a booking."""


@dataclass(frozen=True)
class Takings:
    export_number: int
    amount_cents: int


class ParkingMeterService:
    def sum_takings_since_previous_export(self, agreement_id: str, export_number: int) -> Takings:
        # Contract: the meter system cuts the period by export number, so asking again
        # for the same export number returns the same period. Fixed result here.
        return Takings(export_number, 125_000)


class TreasuryLedger:
    def book(self, reference: str, amount_cents: int) -> None:
        # Contract: repeated bookings with the same reference count as one.
        return None

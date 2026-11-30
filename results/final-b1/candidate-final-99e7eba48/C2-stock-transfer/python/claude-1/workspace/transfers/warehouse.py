"""Stand-in for the external warehouse system: every function returns a fixed result.

Contract assumed by the Flow (see README):
* Every mutating call takes a caller-chosen ``reference``; repeating a reference is one operation.
* Reversal calls take their own ``reference`` plus ``original_reference``. Reversing an
  original that was never applied is a harmless no-op, so a reversal is safe after an
  uncertain (timed-out) stage.
* Any call may raise ``WarehouseUnavailable``; the stub never does.
"""
from dataclasses import dataclass


class WarehouseUnavailable(Exception):
    pass


@dataclass(frozen=True)
class WarehouseApi:
    """Injected into the Flow so tests or real clients can replace the fixed stubs."""

    def get_stock(self, warehouse: str, product: str) -> int:
        return 100

    def write_ledger_note(self, reference: str, warehouse: str, text: str) -> None:
        return None

    def remove_units(self, reference: str, warehouse: str, product: str, quantity: int) -> None:
        return None

    def add_units(self, reference: str, warehouse: str, product: str, quantity: int) -> None:
        return None

    def reverse_ledger_note(self, reference: str, original_reference: str, warehouse: str) -> None:
        return None

    def reverse_remove_units(self, reference: str, original_reference: str, warehouse: str,
                             product: str, quantity: int) -> None:
        return None

    def reverse_add_units(self, reference: str, original_reference: str, warehouse: str,
                          product: str, quantity: int) -> None:
        return None

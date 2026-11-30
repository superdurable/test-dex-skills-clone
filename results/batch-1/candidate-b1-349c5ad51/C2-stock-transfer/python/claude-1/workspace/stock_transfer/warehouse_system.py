"""The warehouse system boundary and a fake that returns fixed results.

Every mutating operation takes a caller-chosen ``reference``. The real system
treats repeated calls with one reference as a single operation, so a retry
after a timeout never applies a change twice. The fake keeps that contract.
"""

from __future__ import annotations

import threading
from typing import Protocol


class WarehouseSystem(Protocol):
    def get_stock(self, warehouse: str, product: str) -> int: ...

    def write_ledger_note(self, warehouse: str, reference: str, text: str) -> None: ...

    def void_ledger_note(self, warehouse: str, reference: str, voids_reference: str) -> None: ...

    def adjust_stock(self, warehouse: str, product: str, delta: int, reference: str) -> None: ...


FIXED_STOCK_UNITS = 100


class FakeWarehouseSystem:
    """No real service is called. Stock reads always return ``FIXED_STOCK_UNITS``.

    Mutations are accepted and recorded once per reference, so tests can see
    duplicate effects. Tests subclass it to inject outages and timeouts.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.applied: dict[str, tuple[object, ...]] = {}
        self.calls: list[tuple[str, str]] = []  # (operation, reference)

    def get_stock(self, warehouse: str, product: str) -> int:
        return FIXED_STOCK_UNITS

    def write_ledger_note(self, warehouse: str, reference: str, text: str) -> None:
        self._apply("ledger", reference, (warehouse, text))

    def void_ledger_note(self, warehouse: str, reference: str, voids_reference: str) -> None:
        self._apply("void", reference, (warehouse, voids_reference))

    def adjust_stock(self, warehouse: str, product: str, delta: int, reference: str) -> None:
        self._apply("stock", reference, (warehouse, product, delta))

    def _apply(self, operation: str, reference: str, effect: tuple[object, ...]) -> None:
        with self._lock:
            self.calls.append((operation, reference))
            self.applied.setdefault(reference, effect)  # same reference == same operation

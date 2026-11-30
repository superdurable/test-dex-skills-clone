"""Warehouse system boundary.

Every operation takes a caller-chosen ``reference``. Repeating a call with the
same reference is one operation (idempotent), including reversals.

The functions below stand in for the real service and return fixed results.
They raise ``WarehouseUnavailable`` when the real system would be unreachable
or time out; the Flow retries those.
"""

from dataclasses import dataclass
from typing import Protocol


class WarehouseUnavailable(Exception):
    """The warehouse system is unreachable or timed out (change may or may not be applied)."""


@dataclass(frozen=True)
class StockChange:
    applied: bool
    reason: str = ""


class WarehouseService(Protocol):
    async def get_stock(self, warehouse: str, product: str) -> int: ...

    async def write_ledger_note(self, warehouse: str, reference: str, text: str) -> None: ...

    async def change_stock(
        self, warehouse: str, product: str, delta: int, reference: str
    ) -> StockChange: ...

    async def reverse_operation(
        self, warehouse: str, original_reference: str, reference: str
    ) -> None:
        """Undo ``original_reference`` if it was applied (ledger note or stock change).

        If it was never applied, it must never apply later; either way nothing
        remains of it. ``reference`` makes the reversal itself idempotent.
        """
        ...


class FixedWarehouseService:
    """Fixed-result stand-in for the real warehouse system."""

    FIXED_STOCK = 100

    async def get_stock(self, warehouse: str, product: str) -> int:
        return self.FIXED_STOCK

    async def write_ledger_note(self, warehouse: str, reference: str, text: str) -> None:
        return None

    async def change_stock(
        self, warehouse: str, product: str, delta: int, reference: str
    ) -> StockChange:
        return StockChange(applied=True)

    async def reverse_operation(
        self, warehouse: str, original_reference: str, reference: str
    ) -> None:
        return None

"""Stand-ins for external services: fixed results, no real calls."""
from dataclasses import dataclass


@dataclass(frozen=True)
class FulfilmentReceipt:
    reference: str


def hand_off_to_fulfilment(purchase_order_id: str, supplier_id: str) -> FulfilmentReceipt:
    """Fake fulfilment service: always accepts and returns a fixed-shape reference."""
    return FulfilmentReceipt(reference=f"FUL-{purchase_order_id}")

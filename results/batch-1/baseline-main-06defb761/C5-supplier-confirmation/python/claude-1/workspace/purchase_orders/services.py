"""External services, replaced by functions that return fixed results."""
from dataclasses import dataclass


@dataclass(frozen=True)
class FulfilmentReceipt:
    reference: str


def submit_to_fulfilment(purchase_order_id: str, supplier_id: str) -> FulfilmentReceipt:
    """Stand-in for the fulfilment service. Always accepts with a fixed reference."""
    return FulfilmentReceipt(reference="FULFIL-0001")

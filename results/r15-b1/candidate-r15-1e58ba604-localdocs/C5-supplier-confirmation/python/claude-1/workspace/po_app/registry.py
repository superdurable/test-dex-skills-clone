from dex import Registry

from .purchase_order_flow import PurchaseOrderFlow

PURCHASE_ORDER_FLOW = PurchaseOrderFlow()


def make_registry() -> Registry:
    return Registry([PURCHASE_ORDER_FLOW])

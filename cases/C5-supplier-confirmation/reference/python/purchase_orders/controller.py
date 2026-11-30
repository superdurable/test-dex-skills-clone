"""A minimal controller: place a purchase order, answer or cancel it, and read its outcome."""

from __future__ import annotations

import os
from typing import Callable, Literal

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    Context,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    Registry,
    open_blob_cache,
)

from purchase_orders.fulfilment_service import FulfilmentServiceClient
from purchase_orders.purchase_order_confirmation_flow import PurchaseOrderConfirmationFlow

SupplierAnswer = Literal["confirm", "decline"]


def purchase_order_flow_id(purchase_order_number: str) -> str:
    return f"purchase-order-{purchase_order_number}"


class PurchaseOrderController:
    def __init__(self, client: Client, flow: PurchaseOrderConfirmationFlow) -> None:
        self.client = client
        self.flow = flow

    def place_purchase_order(self, purchase_order_number: str) -> str:
        """Starts one run per purchase order number; a repeated start starts nothing new."""
        flow_id = purchase_order_flow_id(purchase_order_number)
        try:
            self.client.start_flow(self.flow, flow_id, purchase_order_number)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def answer(self, purchase_order_number: str, answer: SupplierAnswer, note: str) -> bool:
        """Returns False when the order is already closed; an accepted answer may still lose."""
        rpc = (
            self.flow.confirm_purchase_order
            if answer == "confirm"
            else self.flow.decline_purchase_order
        )
        return self._invoke_while_open(rpc, purchase_order_number, note)

    def cancel(self, purchase_order_number: str, reason: str) -> bool:
        """Returns False when the purchase order is already closed."""
        return self._invoke_while_open(
            self.flow.cancel_purchase_order, purchase_order_number, reason
        )

    def read_outcome(self, purchase_order_number: str) -> str:
        """Waits for the final outcome: confirmed, declined, or cancelled."""
        result = self.client.wait_for_flow(purchase_order_flow_id(purchase_order_number))
        return result.single_output(str)

    def _invoke_while_open(
        self,
        rpc: Callable[[Context, str], None],
        purchase_order_number: str,
        value: str,
    ) -> bool:
        try:
            self.client.invoke_rpc(rpc, purchase_order_flow_id(purchase_order_number), value)
            return True
        except FlowNotActiveOrNotFoundError:
            return False


def new_purchase_order_controller() -> PurchaseOrderController:
    flow = PurchaseOrderConfirmationFlow(FulfilmentServiceClient())
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache/purchase-orders", 256 * 1024**2))
    options = ClientOptions(server_address=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    return PurchaseOrderController(Client(Registry([flow]), cache, options), flow)

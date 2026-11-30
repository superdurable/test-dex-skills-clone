"""A minimal controller: start a print order, read whether it is ready, and read its packing summary."""

import os

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowStatus,
    Registry,
    open_blob_cache,
)

from print_order.print_order_flow import PackingSummary, PrintOrder, PrintOrderFlow
from print_order.render_service import RenderServiceClient


def print_order_flow_id(order_number: str) -> str:
    return f"print-order-{order_number}"


class PrintOrderController:
    def __init__(self, client: Client, flow: PrintOrderFlow) -> None:
        self.client = client
        self.flow = flow

    def start_print_order(self, order: PrintOrder) -> str:
        """Starts one run per order number; a repeated start starts nothing new."""
        flow_id = print_order_flow_id(order.order_number)
        try:
            self.client.start_flow(self.flow, flow_id, order)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def read_order_status(self, order_number: str) -> str:
        """Returns "rendering" while the run is open, "ready" once it completed."""
        status = self.client.describe_flow(print_order_flow_id(order_number)).status
        if status == FlowStatus.RUNNING:
            return "rendering"
        if status == FlowStatus.COMPLETED:
            return "ready"
        return status.name.lower()

    def read_packing_summary(self, order_number: str) -> PackingSummary:
        """Waits for the order to be ready and returns its packing summary."""
        result = self.client.wait_for_flow(print_order_flow_id(order_number))
        return result.completions[0].decode(PackingSummary)


def new_print_order_controller(server_address: str | None = None) -> PrintOrderController:
    flow = PrintOrderFlow(RenderServiceClient())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/print-orders", max_bytes=1 << 28)
    )
    options = ClientOptions(
        server_address=server_address or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    )
    client = Client(Registry([flow]), cache, options)
    return PrintOrderController(client, flow)

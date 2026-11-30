"""A minimal controller: start a stock transfer and read its status."""

from __future__ import annotations

import os
from pathlib import Path

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    open_blob_cache,
)

from stock_transfer.stock_transfer_flow import TRANSFER_STATUS, StockTransfer, StockTransferFlow
from stock_transfer.warehouse_service import WarehouseServiceClient


def transfer_flow_id(transfer_id: str) -> str:
    return f"stock-transfer-{transfer_id}"


class StockTransferController:
    def __init__(self, client: Client, flow: StockTransferFlow) -> None:
        self.client = client
        self.flow = flow

    def start_transfer(self, transfer: StockTransfer) -> str:
        """Starts one run per transfer ID; a repeated request starts nothing new."""
        flow_id = transfer_flow_id(transfer.transfer_id)
        try:
            self.client.start_flow(self.flow, flow_id, transfer)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def read_transfer_status(self, transfer_id: str) -> str | None:
        """Returns in-progress, completed, refused, or failed."""
        values = self.client.get_attributes(transfer_flow_id(transfer_id), TRANSFER_STATUS)
        return values.get(TRANSFER_STATUS)


def new_stock_transfer_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> StockTransferController:
    flow = StockTransferFlow(WarehouseServiceClient())
    directory = Path(".dex-blob-cache/stock-transfers")
    directory.mkdir(parents=True, exist_ok=True)
    cache = open_blob_cache(BlobCacheConfig(str(directory), 1 << 28))
    client = Client(Registry((flow,)), cache, ClientOptions(server_address=server_address))
    return StockTransferController(client, flow)

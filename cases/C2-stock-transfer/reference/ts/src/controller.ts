/** A minimal controller: start a stock transfer and read its status. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import { StockTransferFlow, transferStatus, type StockTransfer } from "./stock-transfer-flow.js";
import { FakeWarehouseService } from "./warehouse-service.js";

export class StockTransferController {
  public constructor(
    private readonly client: Client,
    private readonly flow: StockTransferFlow,
  ) {}

  /** Starts one run per transfer ID; a repeated request starts nothing new. */
  public async startTransfer(transfer: StockTransfer): Promise<string> {
    const flowId = transferFlowId(transfer.transferId);
    try {
      await this.client.startFlow(this.flow, flowId, transfer);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns in-progress, completed, refused, or failed. */
  public async readTransferStatus(transferId: string): Promise<string | undefined> {
    const [status] = await this.client.getAttributes(transferFlowId(transferId), transferStatus);
    return status;
  }
}

export function transferFlowId(transferId: string): string {
  return `stock-transfer-${transferId}`;
}

export function newStockTransferController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): StockTransferController {
  const flow = new StockTransferFlow(new FakeWarehouseService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/stock-transfers", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new StockTransferController(client, flow);
}

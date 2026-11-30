/** A minimal controller: start a print order, read whether it is ready, and read its packing summary. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import { PrintOrderFlow, type PackingSummary, type PrintOrder } from "./print-order-flow.js";
import { FakeRenderService } from "./render-service.js";

export class PrintOrderController {
  public constructor(
    private readonly client: Client,
    private readonly flow: PrintOrderFlow,
  ) {}

  /** Starts one run per order number; a repeated start for the same order starts nothing new. */
  public async startPrintOrder(order: PrintOrder): Promise<string> {
    const flowId = printOrderFlowId(order.orderNumber);
    try {
      await this.client.startFlow(this.flow, flowId, order);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns "rendering" while the run is open, "ready" once it completed, or the closed status. */
  public async readOrderStatus(orderNumber: string): Promise<string> {
    const run = await this.client.describeFlow(printOrderFlowId(orderNumber));
    if (run.status === "running") {
      return "rendering";
    }
    return run.status === "completed" ? "ready" : run.status;
  }

  /** Waits for the order to be ready and returns its packing summary. */
  public async readPackingSummary(orderNumber: string): Promise<PackingSummary> {
    const result = await this.client.waitForFlow(printOrderFlowId(orderNumber));
    return result.singleOutput<PackingSummary>();
  }
}

export function printOrderFlowId(orderNumber: string): string {
  return `print-order-${orderNumber}`;
}

export function newPrintOrderController(serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801"): PrintOrderController {
  const flow = new PrintOrderFlow(new FakeRenderService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/print-orders", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new PrintOrderController(client, flow);
}

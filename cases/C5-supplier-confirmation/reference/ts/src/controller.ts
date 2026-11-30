/** A minimal controller: place a purchase order, answer or cancel it, and read its outcome. */

import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  Registry,
  openBlobCache,
  stringCodec,
  type Context,
} from "@superdurable/dex";

import { FakeFulfilmentService } from "./fulfilment-service.js";
import { PurchaseOrderConfirmationFlow } from "./purchase-order-confirmation-flow.js";

export type SupplierAnswer = "confirm" | "decline";

export class PurchaseOrderController {
  public constructor(
    private readonly client: Client,
    private readonly flow: PurchaseOrderConfirmationFlow,
  ) {}

  /** Starts one run per purchase order number; a repeated start starts nothing new. */
  public async placePurchaseOrder(purchaseOrderNumber: string): Promise<string> {
    const flowId = purchaseOrderFlowId(purchaseOrderNumber);
    try {
      await this.client.startFlow(this.flow, flowId, purchaseOrderNumber);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns false when the purchase order is already closed; an accepted answer may still lose. */
  public async answer(purchaseOrderNumber: string, answer: SupplierAnswer, note: string): Promise<boolean> {
    const rpc = answer === "confirm" ? this.flow.confirmPurchaseOrder : this.flow.declinePurchaseOrder;
    return this.invokeWhileOpen(rpc, purchaseOrderNumber, note);
  }

  /** Returns false when the purchase order is already closed. */
  public async cancel(purchaseOrderNumber: string, reason: string): Promise<boolean> {
    return this.invokeWhileOpen(this.flow.cancelPurchaseOrder, purchaseOrderNumber, reason);
  }

  /** Waits for the final outcome: confirmed, declined, or cancelled. */
  public async readOutcome(purchaseOrderNumber: string): Promise<string> {
    const result = await this.client.waitForFlow(purchaseOrderFlowId(purchaseOrderNumber));
    return result.singleOutput(stringCodec);
  }

  private async invokeWhileOpen(
    rpc: (context: Context, input: string) => void,
    purchaseOrderNumber: string,
    input: string,
  ): Promise<boolean> {
    try {
      await this.client.invokeRPC(rpc, purchaseOrderFlowId(purchaseOrderNumber), input);
      return true;
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) {
        return false;
      }
      throw error;
    }
  }
}

export function purchaseOrderFlowId(purchaseOrderNumber: string): string {
  return `purchase-order-${purchaseOrderNumber}`;
}

export function newPurchaseOrderController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): PurchaseOrderController {
  const flow = new PurchaseOrderConfirmationFlow(new FakeFulfilmentService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/purchase-orders", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new PurchaseOrderController(client, flow);
}

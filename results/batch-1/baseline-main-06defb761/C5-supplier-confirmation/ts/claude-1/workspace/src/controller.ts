import { randomUUID } from "node:crypto";
import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  Registry,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  outcomeAttribute,
  outcomeNoteAttribute,
  cancellationReasonAttribute,
  fulfilmentReferenceAttribute,
  fulfilmentHandOffStatusAttribute,
  PurchaseOrderFlow,
  type ActionReceipt,
  type FulfilmentService,
  type PurchaseOrder,
  type PurchaseOrderOutcome,
} from "./purchase-order-flow.js";

/** Fixed-result stand-in for the external fulfilment service. */
export const fixedFulfilmentService: FulfilmentService = {
  handOffPurchaseOrder: async (order) => ({ fulfilmentReference: `FUL-${order.purchaseOrderId}` }),
};

export interface PurchaseOrderState {
  readonly purchaseOrderId: string;
  /** `pending` until decided. Final once it is confirmed, declined or cancelled. */
  readonly outcome: PurchaseOrderOutcome;
  readonly note?: string;
  readonly cancellationReason?: string;
  readonly fulfilmentReference?: string;
  readonly fulfilmentHandOffStatus?: string;
}

const flowIdFor = (purchaseOrderId: string) => `purchase-order-${purchaseOrderId}`;

export class PurchaseOrderController {
  public constructor(
    private readonly client: Client,
    private readonly flow: PurchaseOrderFlow,
    private readonly stopApplication: () => Promise<void>,
  ) {}

  /** Places the purchase order. Retrying the same call is safe. */
  public async placePurchaseOrder(order: PurchaseOrder): Promise<void> {
    await this.client.startFlow(this.flow, flowIdFor(order.purchaseOrderId), order, {
      requestId: `start-${flowIdFor(order.purchaseOrderId)}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [InitialAttribute.of(outcomeAttribute, "pending")],
    });
  }

  public confirmPurchaseOrder(purchaseOrderId: string, note: string): Promise<ActionReceipt> {
    return this.answer(purchaseOrderId, () =>
      this.client.invokeRPC(this.flow.confirmPurchaseOrder, flowIdFor(purchaseOrderId), { note }));
  }

  public declinePurchaseOrder(purchaseOrderId: string, note: string): Promise<ActionReceipt> {
    return this.answer(purchaseOrderId, () =>
      this.client.invokeRPC(this.flow.declinePurchaseOrder, flowIdFor(purchaseOrderId), { note }));
  }

  public cancelPurchaseOrder(purchaseOrderId: string, buyerId: string, note: string): Promise<ActionReceipt> {
    return this.answer(purchaseOrderId, () =>
      this.client.invokeRPC(this.flow.cancelPurchaseOrder, flowIdFor(purchaseOrderId), { buyerId, note }));
  }

  /** Readable by suppliers and buyers at any time, also after the Flow has closed. Undefined if unknown. */
  public async getPurchaseOrderState(purchaseOrderId: string): Promise<PurchaseOrderState | undefined> {
    try {
      const [outcome, note, reason, reference, handOff] = await this.client.getAttributes(
        flowIdFor(purchaseOrderId),
        outcomeAttribute,
        outcomeNoteAttribute,
        cancellationReasonAttribute,
        fulfilmentReferenceAttribute,
        fulfilmentHandOffStatusAttribute,
      );
      return {
        purchaseOrderId,
        outcome: (outcome ?? "pending") as PurchaseOrderOutcome,
        note,
        cancellationReason: reason,
        fulfilmentReference: reference,
        fulfilmentHandOffStatus: handOff,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  public stop(): Promise<void> {
    return this.stopApplication();
  }

  // A closed Flow already has its final outcome, which an answer can no longer change.
  private async answer(purchaseOrderId: string, call: () => Promise<ActionReceipt>): Promise<ActionReceipt> {
    try {
      return await call();
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const state = await this.getPurchaseOrderState(purchaseOrderId);
        if (state === undefined) throw error;
        return { accepted: false, outcome: state.outcome };
      }
      throw error;
    }
  }
}

export async function startPurchaseOrderApplication(
  serverAddress: string,
  fulfilment: FulfilmentService = fixedFulfilmentService,
  blobCacheDirectory = `/tmp/purchase-order-cache-${randomUUID()}`,
): Promise<PurchaseOrderController> {
  const flow = new PurchaseOrderFlow(fulfilment);
  const registry = new Registry([flow]);
  const blobCache: BlobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  return new PurchaseOrderController(client, flow, async () => {
    await worker.close();
    await client.close();
    blobCache.close();
  });
}

import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  IdReusePolicy,
  Registry,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  ANSWER_TIMER_ID,
  PurchaseOrderFlow,
  fulfilmentIdAttr,
  noteAttr,
  outcomeAttr,
  type Outcome,
  type PurchaseOrderState,
} from "./purchase-order-flow.js";

export type Action = "confirm" | "decline" | "cancel";

export interface ActionResult {
  /** True when this action decided the outcome (or is queued to). False when an outcome was already fixed. */
  readonly accepted: boolean;
  readonly state: PurchaseOrderState;
}

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class PurchaseOrderController {
  private constructor(
    private readonly flow: PurchaseOrderFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async create(serverAddress: string, blobCacheDirectory: string): Promise<PurchaseOrderController> {
    const flow = new PurchaseOrderFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    return new PurchaseOrderController(flow, new Client(registry, blobCache, { serverAddress }), worker, blobCache);
  }

  /** Placing the purchase order starts the 48 hour answer window. Idempotent per poId. */
  public async placePurchaseOrder(poId: string, supplierId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, flowId(poId), { poId, supplierId }, {
        requestId: `place-${poId}`,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }

  public confirmPurchaseOrder(poId: string, note: string): Promise<ActionResult> {
    return this.act(poId, "confirm", note);
  }

  public declinePurchaseOrder(poId: string, note: string): Promise<ActionResult> {
    return this.act(poId, "decline", note);
  }

  public cancelPurchaseOrder(poId: string, note: string): Promise<ActionResult> {
    return this.act(poId, "cancel", note);
  }

  /** Readable by suppliers and buyers at any time, including after the process closed. */
  public async getPurchaseOrderState(poId: string): Promise<PurchaseOrderState> {
    const [outcome, note, fulfilmentId] = await this.client.getAttributes(
      flowId(poId),
      outcomeAttr,
      noteAttr,
      fulfilmentIdAttr,
    );
    return { outcome: (outcome ?? "pending") as Outcome, note: note ?? "", fulfilmentId: fulfilmentId ?? "" };
  }

  /** Operator/test hook: fires the 48 hour Timer now through the Client. */
  public async expireAnswerWindow(poId: string): Promise<void> {
    // The Timer exists once the first Step is waiting; retry briefly right after a start.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.skipTimer(flowId(poId), { stepType: "AwaitSupplierAnswer" }, { conditionId: ANSWER_TIMER_ID });
        return;
      } catch (error) {
        if (attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  public async waitUntilClosed(poId: string, timeoutMs: number): Promise<void> {
    await this.client.waitForFlow(flowId(poId), timeoutMs);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  private async act(poId: string, action: Action, note: string): Promise<ActionResult> {
    const rpc =
      action === "confirm"
        ? this.flow.confirmPurchaseOrder
        : action === "decline"
          ? this.flow.declinePurchaseOrder
          : this.flow.cancelPurchaseOrder;
    let accepted: boolean;
    try {
      accepted = await this.client.invokeRPC(rpc, flowId(poId), { note });
    } catch (error) {
      // A late answer finds the Flow closed: the outcome is final and unchanged.
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      accepted = false;
    }
    return { accepted, state: await this.getPurchaseOrderState(poId) };
  }
}

function flowId(poId: string): string {
  return `purchase-order-${poId}`;
}

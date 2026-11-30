import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  Registry,
  StepExecutionId,
  TimerId,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  ANSWER_TIMER_ID,
  PurchaseOrderFlow,
  fulfilmentReference,
  outcome,
  outcomeNote,
  status,
  type AnswerReceipt,
  type PurchaseOrderRequest,
} from "./purchase-order-flow.js";

export interface PurchaseOrderState {
  readonly status: string;
  /** Final outcome; undefined while the supplier answer is still pending. */
  readonly outcome?: "confirmed" | "declined" | "cancelled";
  readonly note?: string;
  readonly fulfilmentReference?: string;
}

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class PurchaseOrderController {
  private constructor(
    private readonly flow: PurchaseOrderFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: ReturnType<typeof openBlobCache>,
  ) {}

  public static async create(serverAddress: string, blobCacheDirectory: string): Promise<PurchaseOrderController> {
    const flow = new PurchaseOrderFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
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

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  /** Buyer places the order. One Flow per purchase order; a replay attaches to the same run. */
  public async placePurchaseOrder(request: PurchaseOrderRequest): Promise<void> {
    await this.client.startFlow(this.flow, flowId(request.purchaseOrderId), request, {
      requestId: `place-${request.purchaseOrderId}`,
      ignoreAlreadyStarted: true,
    });
  }

  public confirm(purchaseOrderId: string, note: string): Promise<AnswerReceipt> {
    return this.answer(() => this.client.invokeRPC(this.flow.confirmPurchaseOrder, flowId(purchaseOrderId), { note }), purchaseOrderId);
  }

  public decline(purchaseOrderId: string, note: string): Promise<AnswerReceipt> {
    return this.answer(() => this.client.invokeRPC(this.flow.declinePurchaseOrder, flowId(purchaseOrderId), { note }), purchaseOrderId);
  }

  public cancel(purchaseOrderId: string, buyerId: string, note: string): Promise<AnswerReceipt> {
    return this.answer(
      () => this.client.invokeRPC(this.flow.cancelPurchaseOrder, flowId(purchaseOrderId), { buyerId, note }),
      purchaseOrderId,
    );
  }

  /** Readable by suppliers and buyers, also after the Flow has closed. */
  public async getState(purchaseOrderId: string): Promise<PurchaseOrderState> {
    const [s, o, n, ref] = await this.client.getAttributes(
      flowId(purchaseOrderId),
      status,
      outcome,
      outcomeNote,
      fulfilmentReference,
    );
    return {
      status: s ?? "starting",
      outcome: o as PurchaseOrderState["outcome"],
      note: n,
      fulfilmentReference: ref,
    };
  }

  /** Test/ops hook: fire the 48 hour deadline without changing the business duration. */
  public async expireSupplierDeadline(purchaseOrderId: string): Promise<void> {
    await this.client.skipTimer(
      flowId(purchaseOrderId),
      StepExecutionId.of("AwaitSupplierAnswer"),
      TimerId.byConditionId(ANSWER_TIMER_ID),
    );
  }

  public async waitUntilClosed(purchaseOrderId: string, timeoutMs: number): Promise<void> {
    await this.client.waitForFlow(flowId(purchaseOrderId), timeoutMs);
  }

  // A late answer cannot change the outcome. If the Flow already closed, report the stored outcome.
  private async answer(call: () => Promise<AnswerReceipt>, purchaseOrderId: string): Promise<AnswerReceipt> {
    try {
      return await call();
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const state = await this.getState(purchaseOrderId);
        return { accepted: false, outcome: state.outcome ?? state.status };
      }
      throw error;
    }
  }
}

function flowId(purchaseOrderId: string): string {
  return `purchase-order-${purchaseOrderId}`;
}

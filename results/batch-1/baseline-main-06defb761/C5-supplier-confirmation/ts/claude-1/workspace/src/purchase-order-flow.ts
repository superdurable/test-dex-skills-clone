import {
  Attribute,
  Channel,
  ExecuteFailure,
  Timer,
  StepList,
  Wait,
  StepRef,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

/** The supplier must answer within this time, otherwise the purchase order is cancelled. */
export const SUPPLIER_ANSWER_DEADLINE_MS = 48 * 60 * 60_000;

export interface PurchaseOrder {
  readonly purchaseOrderId: string;
  readonly supplierId: string;
  readonly buyerId: string;
  readonly description: string;
}

export type PurchaseOrderOutcome = "pending" | "confirmed" | "declined" | "cancelled";
export type CancellationReason = "supplier-answer-timeout" | "buyer-request";

export interface SupplierAnswer {
  readonly note: string;
}

export interface BuyerCancellation {
  readonly buyerId: string;
  readonly note: string;
}

/** Result of every user action. `accepted` is false when the outcome was already decided or is being decided. */
export interface ActionReceipt {
  readonly accepted: boolean;
  readonly outcome: PurchaseOrderOutcome;
}

/** External fulfilment service. Idempotent per key. */
export interface FulfilmentService {
  handOffPurchaseOrder(order: PurchaseOrder, idempotencyKey: string): Promise<{ readonly fulfilmentReference: string }>;
}

function decodeOrder(value: unknown): PurchaseOrder {
  const c = value as Partial<PurchaseOrder>;
  if (
    typeof c?.purchaseOrderId !== "string" ||
    typeof c.supplierId !== "string" ||
    typeof c.buyerId !== "string" ||
    typeof c.description !== "string"
  ) {
    throw new TypeError("invalid PurchaseOrder");
  }
  return { purchaseOrderId: c.purchaseOrderId, supplierId: c.supplierId, buyerId: c.buyerId, description: c.description };
}
export const purchaseOrderCodec = jsonCodec<PurchaseOrder>({ typeName: "PurchaseOrder", decode: decodeOrder });

const supplierAnswerCodec = jsonCodec<SupplierAnswer>({
  typeName: "SupplierAnswer",
  decode: (v) => {
    const c = v as Partial<SupplierAnswer>;
    if (typeof c?.note !== "string") throw new TypeError("invalid SupplierAnswer");
    return { note: c.note };
  },
});
const buyerCancellationCodec = jsonCodec<BuyerCancellation>({
  typeName: "BuyerCancellation",
  decode: (v) => {
    const c = v as Partial<BuyerCancellation>;
    if (typeof c?.buyerId !== "string" || typeof c.note !== "string") throw new TypeError("invalid BuyerCancellation");
    return { buyerId: c.buyerId, note: c.note };
  },
});
const receiptCodec = jsonCodec<ActionReceipt>({
  typeName: "ActionReceipt",
  decode: (v) => {
    const c = v as Partial<ActionReceipt>;
    if (typeof c?.accepted !== "boolean" || typeof c.outcome !== "string") throw new TypeError("invalid ActionReceipt");
    return { accepted: c.accepted, outcome: c.outcome as PurchaseOrderOutcome };
  },
});

// Durable state. The outcome is written once, by AwaitSupplierAnswer, and never changes afterwards.
export const outcomeAttribute = new Attribute("purchase-order-outcome", stringCodec);
export const outcomeNoteAttribute = new Attribute("purchase-order-outcome-note", stringCodec);
export const cancellationReasonAttribute = new Attribute("purchase-order-cancellation-reason", stringCodec);
export const fulfilmentReferenceAttribute = new Attribute("purchase-order-fulfilment-reference", stringCodec);
export const fulfilmentHandOffStatusAttribute = new Attribute("purchase-order-fulfilment-hand-off-status", stringCodec);

const confirmations = new Channel("supplier-confirmations", supplierAnswerCodec);
const declines = new Channel("supplier-declines", supplierAnswerCodec);
const buyerCancellations = new Channel("buyer-cancellations", buyerCancellationCodec);

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Waits for the first of confirmation, decline, buyer cancellation or the 48 hour deadline, and records that outcome."
class AwaitSupplierAnswer implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;

  public getStepType(): string {
    return "AwaitSupplierAnswer";
  }

  public waitFor(_context: Context, _order: PurchaseOrder): Wait {
    return Wait.anyOf(
      confirmations.forOne(),
      declines.forOne(),
      buyerCancellations.forOne(),
      Timer.byDuration(SUPPLIER_ANSWER_DEADLINE_MS, "supplier-answer-deadline"),
    );
  }

  public execute(context: Context, order: PurchaseOrder): StepDecision {
    // Precedence when several are ready together: confirmation, decline, buyer cancellation, deadline.
    const [confirmation] = confirmations.results(context);
    if (confirmation !== undefined) {
      outcomeAttribute.set(context, "confirmed");
      outcomeNoteAttribute.set(context, confirmation.note);
      return goTo(HandOffToFulfilment, order);
    }
    const [decline] = declines.results(context);
    if (decline !== undefined) {
      outcomeAttribute.set(context, "declined");
      outcomeNoteAttribute.set(context, decline.note);
      return gracefulComplete("declined");
    }
    const [cancellation] = buyerCancellations.results(context);
    if (cancellation !== undefined) {
      outcomeAttribute.set(context, "cancelled");
      outcomeNoteAttribute.set(context, cancellation.note);
      cancellationReasonAttribute.set(context, "buyer-request");
      return gracefulComplete("cancelled");
    }
    outcomeAttribute.set(context, "cancelled");
    outcomeNoteAttribute.set(context, "Supplier did not answer within 48 hours");
    cancellationReasonAttribute.set(context, "supplier-answer-timeout");
    return gracefulComplete("cancelled");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hands the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;

  public constructor(private readonly fulfilment: FulfilmentService) {}

  public getStepType(): string {
    return "HandOffToFulfilment";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordFulfilmentHandOffFailure")),
    };
  }

  public async execute(context: Context, order: PurchaseOrder): Promise<StepDecision> {
    const result = await this.fulfilment.handOffPurchaseOrder(order, `${context.flowId}:fulfilment`);
    fulfilmentReferenceAttribute.set(context, result.fulfilmentReference);
    fulfilmentHandOffStatusAttribute.set(context, "handed-off");
    return gracefulComplete("confirmed");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Records that the fulfilment hand-off failed after retries; the outcome stays confirmed."
class RecordFulfilmentHandOffFailure implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;

  public getStepType(): string {
    return "RecordFulfilmentHandOffFailure";
  }

  public execute(context: Context, _order: PurchaseOrder): StepDecision {
    fulfilmentHandOffStatusAttribute.set(context, `failed: ${context.recoveryError?.detail ?? "unknown"}`);
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly awaitSupplierAnswer = new AwaitSupplierAnswer();
  private readonly handOffToFulfilment: HandOffToFulfilment;
  private readonly recordFulfilmentHandOffFailure = new RecordFulfilmentHandOffFailure();

  public constructor(fulfilment: FulfilmentService) {
    this.handOffToFulfilment = new HandOffToFulfilment(fulfilment);
  }

  public getFlowType(): string {
    return "PurchaseOrderFlow";
  }

  public getSteps(): StepList<PurchaseOrder> {
    return StepList.startStep(this.awaitSupplierAnswer).otherSteps(
      this.handOffToFulfilment,
      this.recordFulfilmentHandOffFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        outcomeAttribute,
        outcomeNoteAttribute,
        cancellationReasonAttribute,
        fulfilmentReferenceAttribute,
        fulfilmentHandOffStatusAttribute,
      ],
      channels: [confirmations, declines, buyerCancellations],
    };
  }

  @rpc({ inputCodec: supplierAnswerCodec, outputCodec: receiptCodec })
  public confirmPurchaseOrder(context: Context, answer: SupplierAnswer): RPCResult<ActionReceipt> {
    const outcome = outcomeAttribute.get(context) as PurchaseOrderOutcome;
    if (outcome !== "pending") return { output: { accepted: false, outcome } };
    confirmations.publish(context, answer);
    return { output: { accepted: true, outcome } };
  }

  @rpc({ inputCodec: supplierAnswerCodec, outputCodec: receiptCodec })
  public declinePurchaseOrder(context: Context, answer: SupplierAnswer): RPCResult<ActionReceipt> {
    const outcome = outcomeAttribute.get(context) as PurchaseOrderOutcome;
    if (outcome !== "pending") return { output: { accepted: false, outcome } };
    declines.publish(context, answer);
    return { output: { accepted: true, outcome } };
  }

  @rpc({ inputCodec: buyerCancellationCodec, outputCodec: receiptCodec })
  public cancelPurchaseOrder(context: Context, cancellation: BuyerCancellation): RPCResult<ActionReceipt> {
    const outcome = outcomeAttribute.get(context) as PurchaseOrderOutcome;
    if (outcome !== "pending") return { output: { accepted: false, outcome } };
    buyerCancellations.publish(context, cancellation);
    return { output: { accepted: true, outcome } };
  }
}

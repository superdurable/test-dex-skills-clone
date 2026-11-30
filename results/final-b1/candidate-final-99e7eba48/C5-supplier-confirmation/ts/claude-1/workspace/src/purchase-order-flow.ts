import {
  Attribute,
  Channel,
  Timer,
  Wait,
  StepList,
  StepRef,
  declareRPCMethod,
  goTo,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  booleanCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";
import { handOffToFulfilment } from "./external.js";

export type Outcome = "pending" | "confirmed" | "declined" | "cancelled";

export interface PurchaseOrder {
  readonly poId: string;
  readonly supplierId: string;
}

export interface Answer {
  readonly note: string;
}

export interface PurchaseOrderState {
  readonly outcome: Outcome;
  readonly note: string;
  readonly fulfilmentId: string;
}

/** Business duration: suppliers have 48 hours to answer. */
export const SUPPLIER_ANSWER_WINDOW_MS = 48 * 60 * 60 * 1000;
export const ANSWER_TIMER_ID = "supplier-answer-deadline";

const purchaseOrderCodec = jsonCodec<PurchaseOrder>({
  typeName: "PurchaseOrder",
  decode: (value) => {
    const v = value as Partial<PurchaseOrder>;
    if (typeof v.poId !== "string" || typeof v.supplierId !== "string") {
      throw new TypeError("invalid PurchaseOrder");
    }
    return { poId: v.poId, supplierId: v.supplierId };
  },
});

const answerCodec = jsonCodec<Answer>({
  typeName: "Answer",
  decode: (value) => {
    const v = value as Partial<Answer>;
    return { note: typeof v.note === "string" ? v.note : "" };
  },
});

export const outcomeAttr = new Attribute("outcome", stringCodec);
export const noteAttr = new Attribute("outcome-note", stringCodec);
export const fulfilmentIdAttr = new Attribute("fulfilment-id", stringCodec);

const confirmations = new Channel("supplier-confirmations", answerCodec);
const declines = new Channel("supplier-declines", answerCodec);
const buyerCancellations = new Channel("buyer-cancellations", answerCodec);

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Waits for a confirmation, decline, buyer cancellation or the 48 hour deadline and records whichever came first."
class AwaitSupplierAnswer implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;

  public getStepType(): string {
    return "AwaitSupplierAnswer";
  }

  public waitFor(_context: Context, _po: PurchaseOrder): Wait {
    return Wait.anyOf(
      confirmations.forOne(),
      declines.forOne(),
      buyerCancellations.forOne(),
      Timer.byDuration(SUPPLIER_ANSWER_WINDOW_MS, ANSWER_TIMER_ID),
    );
  }

  public execute(context: Context, po: PurchaseOrder): StepDecision {
    // Precedence when answers are ready together: confirmation first.
    const [confirmation] = confirmations.results(context);
    if (confirmation) {
      outcomeAttr.set(context, "confirmed");
      noteAttr.set(context, confirmation.note);
      return goTo(HandOffToFulfilment, po);
    }
    const [decline] = declines.results(context);
    if (decline) {
      outcomeAttr.set(context, "declined");
      noteAttr.set(context, decline.note);
      return gracefulComplete("declined");
    }
    const [cancellation] = buyerCancellations.results(context);
    if (cancellation) {
      outcomeAttr.set(context, "cancelled");
      noteAttr.set(context, cancellation.note);
      return gracefulComplete("cancelled");
    }
    // Only the Timer is left: no answer within 48 hours.
    outcomeAttr.set(context, "cancelled");
    noteAttr.set(context, "No supplier answer within 48 hours");
    return gracefulComplete("cancelled");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hands the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;

  public getStepType(): string {
    return "HandOffToFulfilment";
  }

  public getStepOptions() {
    return {
      executeMethodTimeoutMs: 30_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 5 * 60_000 },
    };
  }

  public async execute(context: AsyncContext, po: PurchaseOrder): Promise<StepDecision> {
    const receipt = await handOffToFulfilment(po.poId, noteAttr.get(context) ?? "", `${context.flowId}:fulfilment`);
    fulfilmentIdAttr.set(context, receipt.fulfilmentId);
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly awaitSupplierAnswer = new AwaitSupplierAnswer();
  private readonly handOffToFulfilment = new HandOffToFulfilment();

  public getFlowType(): string {
    return "PurchaseOrderFlow";
  }

  public getSteps(): StepList<PurchaseOrder> {
    return StepList.startStep(this.awaitSupplierAnswer).otherSteps(this.handOffToFulfilment);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [outcomeAttr, noteAttr, fulfilmentIdAttr],
      channels: [confirmations, declines, buyerCancellations],
    };
  }

  /** RPCs only publish; the waiting Step decides. Returns false once an outcome is already fixed. */
  public confirmPurchaseOrder(context: Context, answer: Answer): RPCResult<boolean> {
    return this.publish(context, confirmations, answer);
  }

  public declinePurchaseOrder(context: Context, answer: Answer): RPCResult<boolean> {
    return this.publish(context, declines, answer);
  }

  public cancelPurchaseOrder(context: Context, answer: Answer): RPCResult<boolean> {
    return this.publish(context, buyerCancellations, answer);
  }

  private publish(context: Context, channel: Channel<Answer>, answer: Answer): RPCResult<boolean> {
    if ((outcomeAttr.get(context) ?? "pending") !== "pending") {
      return { output: false };
    }
    channel.publish(context, answer);
    return { output: true };
  }
}

const rpcOptions = { inputCodec: answerCodec, outputCodec: booleanCodec };
declareRPCMethod(PurchaseOrderFlow, "confirmPurchaseOrder", rpcOptions);
declareRPCMethod(PurchaseOrderFlow, "declinePurchaseOrder", rpcOptions);
declareRPCMethod(PurchaseOrderFlow, "cancelPurchaseOrder", rpcOptions);

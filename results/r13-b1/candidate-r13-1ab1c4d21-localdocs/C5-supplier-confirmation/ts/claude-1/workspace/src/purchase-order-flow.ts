import {
  Attribute, Channel, ExecuteFailure, Timer, Wait, StepList, jsonCodec, rpc, goTo, gracefulComplete,
  stringCodec, IndexType,
  type Context, type AsyncContext, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

export interface PurchaseOrder {
  readonly purchaseOrderNumber: string;
}
export type Outcome = "confirmed" | "declined" | "cancelled";
export interface AnswerResult {
  /** true when this call is what the purchase order's outcome rests on, or it was queued before the decision */
  readonly accepted: boolean;
  /** the final outcome if already decided, otherwise "awaiting" */
  readonly outcome: Outcome | "awaiting";
}

const purchaseOrderCodec = jsonCodec<PurchaseOrder>({
  typeName: "PurchaseOrder",
  decode: (v) => {
    const c = v as Partial<PurchaseOrder>;
    if (typeof c.purchaseOrderNumber !== "string" || c.purchaseOrderNumber === "") throw new TypeError("invalid PurchaseOrder");
    return { purchaseOrderNumber: c.purchaseOrderNumber };
  },
});
const answerResultCodec = jsonCodec<AnswerResult>({ typeName: "AnswerResult", decode: (v) => v as AnswerResult });

export const outcomeAttr = new Attribute("outcome", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
export const outcomeNoteAttr = new Attribute("outcome-note", stringCodec);
/** "supplier-timeout" or "buyer" when cancelled */
export const cancelReasonAttr = new Attribute("cancel-reason", stringCodec);
export const fulfilmentNumberAttr = new Attribute("fulfilment-number", stringCodec);
/** "pending" | "handed-over" | "failed" (confirmed orders only) */
export const fulfilmentStatusAttr = new Attribute("fulfilment-status", stringCodec);

const confirmations = new Channel("confirmations", stringCodec);
const declines = new Channel("declines", stringCodec);
const cancellations = new Channel("cancellations", stringCodec);

const ANSWER_DEADLINE_SECONDS = Number(process.env.PO_ANSWER_DEADLINE_SECONDS ?? 48 * 3600);

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Waits for the first of confirmation, decline, buyer cancellation or the 48-hour deadline."
class AwaitSupplierAnswer implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public getStepType(): string {
    return "AwaitSupplierAnswer";
  }
  public waitFor(_context: Context, _po: PurchaseOrder): Wait {
    // Timer wins ties of one check, then channels in declaration order: confirmation outranks decline.
    return Wait.anyOf(
      Timer.byDuration(ANSWER_DEADLINE_SECONDS * 1000, "answer-deadline"),
      confirmations.forOne(),
      declines.forOne(),
      cancellations.forOne(),
    );
  }
  public execute(context: Context, po: PurchaseOrder): StepDecision {
    const [confirmNote] = confirmations.results(context);
    const [declineNote] = declines.results(context);
    const [cancelNote] = cancellations.results(context);
    if (confirmNote !== undefined) {
      outcomeAttr.set(context, "confirmed");
      outcomeNoteAttr.set(context, confirmNote);
      fulfilmentStatusAttr.set(context, "pending");
      return goTo(HandOffToFulfilment, po);
    }
    if (declineNote !== undefined) {
      outcomeAttr.set(context, "declined");
      outcomeNoteAttr.set(context, declineNote);
      return gracefulComplete("declined");
    }
    outcomeAttr.set(context, "cancelled");
    if (cancelNote !== undefined) {
      cancelReasonAttr.set(context, "buyer");
      outcomeNoteAttr.set(context, cancelNote);
    } else {
      cancelReasonAttr.set(context, "supplier-timeout");
      outcomeNoteAttr.set(context, "No supplier answer within the deadline");
    }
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
      heartbeatTimeoutMs: 30_000,
      executeFailure: ExecuteFailure.proceedTo(RecordFulfilmentFailure),
    };
  }
  public async execute(context: AsyncContext, po: PurchaseOrder): Promise<StepDecision> {
    const base = process.env.DEX_TEST_SERVICES_URL;
    if (!base) throw new Error("DEX_TEST_SERVICES_URL is not set");
    // The PO number is the receiver-side identity of this hand-over, so a repeat refers to the same order.
    const res = await fetch(`${base}/fulfilment/purchase-orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `po-fulfilment-${po.purchaseOrderNumber}` },
      body: JSON.stringify({ purchase_order_number: po.purchaseOrderNumber }),
      signal: context.cancellationSignal,
    });
    if (!res.ok) throw new Error(`fulfilment responded ${res.status}`);
    const body = (await res.json()) as { fulfilment_number: string };
    fulfilmentNumberAttr.set(context, body.fulfilment_number);
    fulfilmentStatusAttr.set(context, "handed-over");
    return gracefulComplete("confirmed");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Records that fulfilment hand-over failed for a confirmed purchase order."
class RecordFulfilmentFailure implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public getStepType(): string {
    return "RecordFulfilmentFailure";
  }
  public execute(context: Context, _po: PurchaseOrder): StepDecision {
    fulfilmentStatusAttr.set(context, "failed");
    return gracefulComplete("confirmed");
  }
}

function current(context: Context): Outcome | "awaiting" {
  return (outcomeAttr.get(context) as Outcome | undefined) ?? "awaiting";
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly awaitSupplierAnswer = new AwaitSupplierAnswer();
  private readonly handOffToFulfilment = new HandOffToFulfilment();
  private readonly recordFulfilmentFailure = new RecordFulfilmentFailure();

  public getFlowType(): string {
    return "PurchaseOrderFlow";
  }
  public getSteps(): StepList<PurchaseOrder> {
    return StepList.startStep(this.awaitSupplierAnswer).otherSteps(this.handOffToFulfilment, this.recordFulfilmentFailure);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [outcomeAttr, outcomeNoteAttr, cancelReasonAttr, fulfilmentNumberAttr, fulfilmentStatusAttr],
      channels: [confirmations, declines, cancellations],
    };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: answerResultCodec })
  public confirmPurchaseOrder(context: Context, note: string): RPCResult<AnswerResult> {
    const o = current(context);
    if (o !== "awaiting") return { output: { accepted: false, outcome: o } };
    confirmations.publish(context, note);
    return { output: { accepted: true, outcome: "awaiting" } };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: answerResultCodec })
  public declinePurchaseOrder(context: Context, note: string): RPCResult<AnswerResult> {
    const o = current(context);
    if (o !== "awaiting") return { output: { accepted: false, outcome: o } };
    declines.publish(context, note);
    return { output: { accepted: true, outcome: "awaiting" } };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: answerResultCodec })
  public cancelPurchaseOrder(context: Context, note: string): RPCResult<AnswerResult> {
    const o = current(context);
    if (o !== "awaiting") return { output: { accepted: false, outcome: o } };
    cancellations.publish(context, note);
    return { output: { accepted: true, outcome: "awaiting" } };
  }
}

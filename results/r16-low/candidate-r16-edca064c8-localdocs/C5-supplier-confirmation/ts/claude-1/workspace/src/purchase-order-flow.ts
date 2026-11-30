import {
  Attribute, Channel, rpc, Timer, Wait, StepList, StepRef, IndexType,
  gracefulComplete, goTo, jsonCodec, stringCodec,
  type Context, type AsyncContext, type Flow, type Step, type StepDecision,
  type PersistenceSchema, type RPCResult, type StepOptions,
} from "@superdurable/dex";

export type Outcome = "pending" | "confirmed" | "declined" | "cancelled";

export interface PurchaseOrder {
  readonly purchaseOrderNumber: string;
}
export const purchaseOrderCodec = jsonCodec<PurchaseOrder>({
  typeName: "PurchaseOrder",
  decode: (v) => {
    const c = v as Partial<PurchaseOrder>;
    if (typeof c.purchaseOrderNumber !== "string" || c.purchaseOrderNumber === "") throw new TypeError("invalid PurchaseOrder");
    return { purchaseOrderNumber: c.purchaseOrderNumber };
  },
});

export interface Answer { readonly note: string }
const answerCodec = jsonCodec<Answer>({
  typeName: "Answer",
  decode: (v) => ({ note: typeof (v as Answer)?.note === "string" ? (v as Answer).note : "" }),
});

/** 48 hours, as specified. Override only for tests via env. */
export const ANSWER_WINDOW_MS = Number(process.env.PO_ANSWER_WINDOW_MS ?? 48 * 3600 * 1000);

export const outcome = new Attribute("outcome", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
export const outcomeNote = new Attribute("outcome-note", stringCodec);
export const fulfilmentNumber = new Attribute("fulfilment-number", stringCodec);

const confirmations = new Channel("confirmations", answerCodec);
const declines = new Channel("declines", answerCodec);
const buyerCancels = new Channel("buyer-cancels", answerCodec);

export interface FulfilmentGateway {
  handOver(purchaseOrderNumber: string, signal: AbortSignal): Promise<string>;
}

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Waits for confirmation, decline, buyer cancellation or the 48 hour deadline; the first one decides."
class AwaitSupplierAnswer implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public getStepType(): string { return "AwaitSupplierAnswer"; }

  public getStepOptions(): StepOptions {
    // Same lock as the answering RPCs: they cannot slip in while the decision is taken.
    return { executeLockAttributes: [outcome.lock()] };
  }

  public waitFor(_context: Context, _po: PurchaseOrder): Wait {
    // Order matters on ties: the Timer wins first, then channels in declaration order,
    // so a confirmation beats a simultaneous decline.
    return Wait.anyOf(
      Timer.byDuration(ANSWER_WINDOW_MS, "answer-deadline"),
      confirmations.forOne(),
      declines.forOne(),
      buyerCancels.forOne(),
    );
  }

  public execute(context: Context, po: PurchaseOrder): StepDecision {
    if (context.hasTimerFired()) {
      outcome.set(context, "cancelled");
      outcomeNote.set(context, "No supplier answer within 48 hours");
      return gracefulComplete("cancelled");
    }
    const [confirm] = confirmations.results(context);
    if (confirm) {
      outcome.set(context, "confirmed");
      outcomeNote.set(context, confirm.note);
      return goTo(HandOverToFulfilment, po);
    }
    const [decline] = declines.results(context);
    if (decline) {
      outcome.set(context, "declined");
      outcomeNote.set(context, decline.note);
      return gracefulComplete("declined");
    }
    const [cancel] = buyerCancels.results(context);
    outcome.set(context, "cancelled");
    outcomeNote.set(context, cancel?.note ? `Cancelled by buyer: ${cancel.note}` : "Cancelled by buyer");
    return gracefulComplete("cancelled");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hands the confirmed purchase order to the fulfilment service."
class HandOverToFulfilment implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public constructor(private readonly gateway: FulfilmentGateway) {}
  public getStepType(): string { return "HandOverToFulfilment"; }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 };
  }

  public async execute(context: AsyncContext, po: PurchaseOrder): Promise<StepDecision> {
    // The PO number is the stable key; repeated hand-overs refer to the same order.
    const number = await this.gateway.handOver(po.purchaseOrderNumber, context.cancellationSignal);
    fulfilmentNumber.set(context, number);
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly await = new AwaitSupplierAnswer();
  private readonly handOver: HandOverToFulfilment;
  public constructor(gateway: FulfilmentGateway) { this.handOver = new HandOverToFulfilment(gateway); }

  public getFlowType(): string { return "PurchaseOrderFlow"; }
  public getSteps(): StepList<PurchaseOrder> {
    return StepList.startStep(this.await).otherSteps(this.handOver);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [outcome, outcomeNote, fulfilmentNumber],
      channels: [confirmations, declines, buyerCancels],
    };
  }

  // Each RPC admits an answer only while the order is still pending.
  @rpc({ inputCodec: answerCodec, outputCodec: stringCodec, lockAttributes: [outcome.lock()] })
  public confirmPurchaseOrder(context: Context, answer: Answer): RPCResult<string> {
    return this.admit(context, confirmations, answer);
  }
  @rpc({ inputCodec: answerCodec, outputCodec: stringCodec, lockAttributes: [outcome.lock()] })
  public declinePurchaseOrder(context: Context, answer: Answer): RPCResult<string> {
    return this.admit(context, declines, answer);
  }
  @rpc({ inputCodec: answerCodec, outputCodec: stringCodec, lockAttributes: [outcome.lock()] })
  public cancelPurchaseOrder(context: Context, answer: Answer): RPCResult<string> {
    return this.admit(context, buyerCancels, answer);
  }

  private admit(context: Context, channel: Channel<Answer>, answer: Answer): RPCResult<string> {
    const current = outcome.get(context) ?? "pending";
    if (current !== "pending") return { output: current }; // too late: outcome is final
    channel.publish(context, answer);
    return { output: "accepted" };
  }
}

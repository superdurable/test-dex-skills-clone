import {
  Attribute, Channel, ExecuteFailure, Flow, StepList, Timer, Wait, goTo, gracefulComplete, rpc,
  stringCodec, jsonCodec,
  type AsyncContext, type Context, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const ANSWER_WINDOW_MS = 48 * 60 * 60 * 1000;

export interface PurchaseOrder {
  readonly purchaseOrderNumber: string;
  /** Test hook only; defaults to 48 hours. */
  readonly answerWindowMs?: number;
}

const purchaseOrderCodec = jsonCodec<PurchaseOrder>({
  typeName: "PurchaseOrder",
  decode: (value) => {
    const v = value as Partial<PurchaseOrder>;
    if (typeof v.purchaseOrderNumber !== "string" || v.purchaseOrderNumber === "") {
      throw new TypeError("invalid PurchaseOrder");
    }
    return { purchaseOrderNumber: v.purchaseOrderNumber, answerWindowMs: v.answerWindowMs };
  },
});

export type Outcome = "pending" | "confirmed" | "declined" | "cancelled";

export const outcomeAttr = new Attribute("outcome", stringCodec);
export const noteAttr = new Attribute("outcome-note", stringCodec);
export const fulfilmentAttr = new Attribute("fulfilment-number", stringCodec);
export const confirmations = new Channel("confirmations", stringCodec);
export const declinations = new Channel("declinations", stringCodec);
export const cancellations = new Channel("cancellations", stringCodec);

export interface FulfilmentGateway {
  handOver(purchaseOrderNumber: string, signal: AbortSignal): Promise<string>;
}

class AwaitAnswer implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public getStepType(): string { return "AwaitAnswer"; }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [outcomeAttr.lock()] };
  }

  // Confirmation is declared first: it wins a tie with a decline or a buyer cancel.
  public waitFor(_context: Context, order: PurchaseOrder): Wait {
    return Wait.anyOf(
      confirmations.forOne(),
      declinations.forOne(),
      cancellations.forOne(),
      Timer.byDuration(order.answerWindowMs ?? ANSWER_WINDOW_MS, "answer-deadline"),
    );
  }

  public execute(context: Context, order: PurchaseOrder): StepDecision {
    if (outcomeAttr.get(context) !== "pending") {
      return gracefulComplete("already-decided");
    }
    const [confirm] = confirmations.results(context);
    const [decline] = declinations.results(context);
    const [cancel] = cancellations.results(context);
    if (confirm !== undefined) {
      outcomeAttr.set(context, "confirmed");
      noteAttr.set(context, confirm);
      return goTo(HandOffToFulfilment, order);
    }
    if (decline !== undefined) {
      outcomeAttr.set(context, "declined");
      noteAttr.set(context, decline);
      return gracefulComplete("declined");
    }
    if (cancel !== undefined) {
      outcomeAttr.set(context, "cancelled");
      noteAttr.set(context, `buyer: ${cancel}`);
      return gracefulComplete("cancelled");
    }
    // Timer fired with no answer.
    outcomeAttr.set(context, "cancelled");
    noteAttr.set(context, "no answer from supplier in time");
    return gracefulComplete("cancelled");
  }
}

class HandOffToFulfilment implements Step<PurchaseOrder> {
  public readonly inputCodec = purchaseOrderCodec;
  public constructor(private readonly gateway: FulfilmentGateway) {}
  public getStepType(): string { return "HandOffToFulfilment"; }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 };
  }

  // The purchase order number is the idempotency key of the hand-over.
  public async execute(context: AsyncContext, order: PurchaseOrder): Promise<StepDecision> {
    const number = await this.gateway.handOver(order.purchaseOrderNumber, context.cancellationSignal);
    fulfilmentAttr.set(context, number);
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly awaitAnswer = new AwaitAnswer();
  private readonly handOff: HandOffToFulfilment;

  public constructor(gateway: FulfilmentGateway) {
    this.handOff = new HandOffToFulfilment(gateway);
  }

  public getFlowType(): string { return "PurchaseOrderFlow"; }

  public getSteps(): StepList<PurchaseOrder> {
    return StepList.startStep(this.awaitAnswer).otherSteps(this.handOff);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [outcomeAttr, noteAttr, fulfilmentAttr],
      channels: [confirmations, declinations, cancellations],
    };
  }

  /** Returns "accepted", or the outcome already decided. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [outcomeAttr.lock()] })
  public confirmPurchaseOrder(context: Context, note: string): RPCResult<string> {
    return this.admit(context, confirmations, note);
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [outcomeAttr.lock()] })
  public declinePurchaseOrder(context: Context, note: string): RPCResult<string> {
    return this.admit(context, declinations, note);
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [outcomeAttr.lock()] })
  public cancelPurchaseOrder(context: Context, note: string): RPCResult<string> {
    return this.admit(context, cancellations, note);
  }

  private admit(context: Context, channel: Channel<string>, note: string): RPCResult<string> {
    const outcome = outcomeAttr.get(context);
    if (outcome !== "pending") {
      return { output: outcome ?? "unknown" };
    }
    channel.publish(context, note);
    return { output: "accepted" };
  }
}

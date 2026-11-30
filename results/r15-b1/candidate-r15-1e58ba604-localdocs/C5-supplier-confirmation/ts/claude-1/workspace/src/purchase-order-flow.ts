import {
  Attribute, Channel, ExecuteFailure, IndexType, Timer, Wait, StepList,
  goTo, gracefulComplete, jsonCodec, stringCodec, rpc,
  type Context, type AsyncContext, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const SUPPLIER_ANSWER_WINDOW_MS = 48 * 60 * 60 * 1000;

export type Outcome = "confirmed" | "declined" | "cancelled";
export type Status = "awaiting" | Outcome;

export interface PurchaseOrderInput {
  readonly poNumber: string;
}
export const inputCodec = jsonCodec<PurchaseOrderInput>({
  typeName: "PurchaseOrderInput",
  decode: (v) => {
    const c = v as Partial<PurchaseOrderInput>;
    if (typeof c.poNumber !== "string" || c.poNumber === "") throw new TypeError("invalid PurchaseOrderInput");
    return { poNumber: c.poNumber };
  },
});

export interface Answer { readonly note: string }
const answerCodec = jsonCodec<Answer>({
  typeName: "Answer",
  decode: (v) => ({ note: String((v as Partial<Answer>)?.note ?? "") }),
});

export interface AnswerResult {
  /** true: stored for the waiting Step. false: the purchase order was already decided. */
  readonly accepted: boolean;
  readonly status: Status;
}
const answerResultCodec = jsonCodec<AnswerResult>();

// Single source of the final outcome. Indexed so buyers can search by status.
export const statusAttr = new Attribute("po-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
export const noteAttr = new Attribute("po-note", stringCodec);
export const decidedByAttr = new Attribute("po-decided-by", stringCodec);
export const fulfilmentNumberAttr = new Attribute("po-fulfilment-number", stringCodec);
export const fulfilmentStatusAttr = new Attribute("po-fulfilment-status", stringCodec);

// Declaration order is the tie-break: confirmation > decline > buyer cancel.
const confirmations = new Channel("po-confirmations", answerCodec);
const declines = new Channel("po-declines", answerCodec);
const cancellations = new Channel("po-cancellations", answerCodec);

export interface FulfilmentGateway {
  handOff(poNumber: string, signal: AbortSignal): Promise<string>;
}
/** A permanent rejection by the fulfilment service (HTTP 4xx): never retried. */
export class FulfilmentRejectedError extends Error {}

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Waits for the first of confirmation, decline, buyer cancellation or the 48 hour deadline and records the outcome."
class AwaitSupplierAnswer implements Step<PurchaseOrderInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "AwaitSupplierAnswer"; }

  public waitFor(_c: Context, _i: PurchaseOrderInput): Wait {
    return Wait.anyOf(
      confirmations.forOne(),
      declines.forOne(),
      cancellations.forOne(),
      Timer.byDuration(SUPPLIER_ANSWER_WINDOW_MS, "supplier-deadline"),
    );
  }

  public execute(context: Context, input: PurchaseOrderInput): StepDecision {
    // Only the selected Condition consumes messages; anything arriving later stays queued and is ignored.
    const [confirm] = confirmations.results(context);
    const [decline] = declines.results(context);
    const [cancel] = cancellations.results(context);
    if (confirm) {
      statusAttr.set(context, "confirmed");
      noteAttr.set(context, confirm.note);
      decidedByAttr.set(context, "supplier");
      return goTo(HandOffToFulfilment, input);
    }
    if (decline) {
      statusAttr.set(context, "declined");
      noteAttr.set(context, decline.note);
      decidedByAttr.set(context, "supplier");
      return gracefulComplete("declined");
    }
    if (cancel) {
      statusAttr.set(context, "cancelled");
      noteAttr.set(context, cancel.note);
      decidedByAttr.set(context, "buyer");
      return gracefulComplete("cancelled");
    }
    // Timer fired.
    statusAttr.set(context, "cancelled");
    noteAttr.set(context, "No supplier answer within 48 hours");
    decidedByAttr.set(context, "timeout");
    return gracefulComplete("cancelled");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hands the confirmed purchase order to the fulfilment service, keyed by its number."
class HandOffToFulfilment implements Step<PurchaseOrderInput> {
  public readonly inputCodec = inputCodec;
  public constructor(private readonly gateway: FulfilmentGateway) {}
  public getStepType(): string { return "HandOffToFulfilment"; }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      heartbeatTimeoutMs: 30_000,
      executeFailure: ExecuteFailure.proceedTo(RecordFulfilmentFailure),
    };
  }

  public async execute(context: AsyncContext, input: PurchaseOrderInput): Promise<StepDecision> {
    try {
      // The purchase order number is the natural idempotency identity of the hand-off.
      const number = await this.gateway.handOff(input.poNumber, context.cancellationSignal);
      fulfilmentNumberAttr.set(context, number);
      fulfilmentStatusAttr.set(context, "handed-over");
      return gracefulComplete("confirmed");
    } catch (error) {
      if (error instanceof FulfilmentRejectedError) {
        return goTo(RecordFulfilmentFailure, input);
      }
      throw error; // transient: Dex retries
    }
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Records that fulfilment could not take over; the purchase order stays confirmed."
class RecordFulfilmentFailure implements Step<PurchaseOrderInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "RecordFulfilmentFailure"; }
  public execute(context: Context, _i: PurchaseOrderInput): StepDecision {
    fulfilmentStatusAttr.set(context, "failed");
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrderInput> {
  private readonly await = new AwaitSupplierAnswer();
  private readonly handOff: HandOffToFulfilment;
  private readonly failure = new RecordFulfilmentFailure();

  public constructor(gateway: FulfilmentGateway) {
    this.handOff = new HandOffToFulfilment(gateway);
  }

  public getFlowType(): string { return "PurchaseOrderFlow"; }

  public getSteps(): StepList<PurchaseOrderInput> {
    return StepList.startStep(this.await).otherSteps(this.handOff, this.failure);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [statusAttr, noteAttr, decidedByAttr, fulfilmentNumberAttr, fulfilmentStatusAttr],
      channels: [confirmations, declines, cancellations],
    };
  }

  // The RPCs only store the message (no lock, so concurrent callers are never refused).
  // The waiting Step alone decides, so the first outcome wins and later messages change nothing.
  @rpc({ inputCodec: answerCodec, outputCodec: answerResultCodec })
  public confirmPurchaseOrder(context: Context, answer: Answer): RPCResult<AnswerResult> {
    return { output: publishIfOpen(context, confirmations, answer) };
  }

  @rpc({ inputCodec: answerCodec, outputCodec: answerResultCodec })
  public declinePurchaseOrder(context: Context, answer: Answer): RPCResult<AnswerResult> {
    return { output: publishIfOpen(context, declines, answer) };
  }

  @rpc({ inputCodec: answerCodec, outputCodec: answerResultCodec })
  public cancelPurchaseOrder(context: Context, answer: Answer): RPCResult<AnswerResult> {
    return { output: publishIfOpen(context, cancellations, answer) };
  }
}

function publishIfOpen(context: Context, channel: Channel<Answer>, answer: Answer): AnswerResult {
  const status = (statusAttr.get(context) as Status | undefined) ?? "awaiting";
  if (status !== "awaiting") return { accepted: false, status };
  channel.publish(context, answer);
  return { accepted: true, status };
}


import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  StepRef,
  Timer,
  Wait,
  gracefulComplete,
  goTo,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { handOffToFulfilment } from "./external.js";

export type Outcome = "confirmed" | "declined" | "cancelled";
export type CancelReason = "supplier-timeout" | "buyer";

export interface PurchaseOrderRequest {
  readonly purchaseOrderId: string;
  readonly supplierId: string;
  readonly buyerId: string;
}
export interface SupplierAnswer {
  readonly note: string;
}
export interface BuyerCancellation {
  readonly buyerId: string;
  readonly note: string;
}
/** Result of an answering RPC: whether it was still before the decision. */
export interface AnswerReceipt {
  readonly accepted: boolean;
  readonly outcome: string;
}

const requestCodec = jsonCodec<PurchaseOrderRequest>();
const answerCodec = jsonCodec<SupplierAnswer>();
const cancellationCodec = jsonCodec<BuyerCancellation>();
const receiptCodec = jsonCodec<AnswerReceipt>();

export const ANSWER_DEADLINE_MS = 48 * 60 * 60_000;
export const ANSWER_TIMER_ID = "supplier-answer-deadline";

const PENDING = "awaiting-supplier";

// Final outcome: absent while pending; set once by the deciding Step.
export const status = new Attribute("status", stringCodec);
export const outcome = new Attribute("outcome", stringCodec);
export const outcomeNote = new Attribute("outcome-note", stringCodec);
export const fulfilmentReference = new Attribute("fulfilment-reference", stringCodec);

const confirmations = new Channel("supplier-confirmations", answerCodec);
const declines = new Channel("supplier-declines", answerCodec);
const cancellations = new Channel("buyer-cancellations", cancellationCodec);

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Open the purchase order and mark it as waiting for the supplier."
class OpenPurchaseOrder implements Step<PurchaseOrderRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "OpenPurchaseOrder";
  }
  public execute(context: Context, request: PurchaseOrderRequest): StepDecision {
    status.set(context, PENDING);
    return goTo(AwaitSupplierAnswer, request);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Race confirmation, decline, buyer cancellation and the 48 hour deadline; the first one decides."
class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "AwaitSupplierAnswer";
  }
  public waitFor(_context: Context, _request: PurchaseOrderRequest): Wait {
    // Declaration order is priority when several are ready together: confirmation first.
    return Wait.anyOf(
      confirmations.forOne(),
      declines.forOne(),
      cancellations.forOne(),
      Timer.byDuration(ANSWER_DEADLINE_MS, ANSWER_TIMER_ID),
    );
  }
  public execute(context: Context, request: PurchaseOrderRequest): StepDecision {
    const [confirmation] = confirmations.results(context);
    if (confirmation !== undefined) {
      outcome.set(context, "confirmed");
      outcomeNote.set(context, confirmation.note);
      status.set(context, "confirmed");
      return goTo(HandOffToFulfilment, request);
    }
    const [decline] = declines.results(context);
    if (decline !== undefined) {
      outcome.set(context, "declined");
      outcomeNote.set(context, decline.note);
      status.set(context, "declined");
      return gracefulComplete("declined");
    }
    const [cancellation] = cancellations.results(context);
    if (cancellation !== undefined) {
      outcome.set(context, "cancelled");
      outcomeNote.set(context, `buyer: ${cancellation.note}`);
      status.set(context, "cancelled");
      return gracefulComplete("cancelled");
    }
    if (context.hasTimerFired()) {
      outcome.set(context, "cancelled");
      outcomeNote.set(context, "supplier-timeout: no answer within 48 hours");
      status.set(context, "cancelled");
      return gracefulComplete("cancelled");
    }
    throw new Error("supplier answer wait ended without a winner");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment implements Step<PurchaseOrderRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "HandOffToFulfilment";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordHandOffFailure")),
    };
  }
  public async execute(context: AsyncContext, request: PurchaseOrderRequest): Promise<StepDecision> {
    const receipt = await handOffToFulfilment(
      request.purchaseOrderId,
      `${context.flowId}:fulfilment`,
      context.cancellationSignal,
    );
    fulfilmentReference.set(context, receipt.reference);
    return gracefulComplete("confirmed");
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Record that the fulfilment hand-off failed; the confirmed outcome stays."
class RecordHandOffFailure implements Step<PurchaseOrderRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "RecordHandOffFailure";
  }
  public execute(context: Context, _request: PurchaseOrderRequest): StepDecision {
    status.set(context, "confirmed-handoff-failed");
    return gracefulComplete("confirmed");
  }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
  private readonly openPurchaseOrder = new OpenPurchaseOrder();
  private readonly awaitSupplierAnswer = new AwaitSupplierAnswer();
  private readonly handOffToFulfilment = new HandOffToFulfilment();
  private readonly recordHandOffFailure = new RecordHandOffFailure();

  public getFlowType(): string {
    return "PurchaseOrderFlow";
  }
  public getSteps(): StepList<PurchaseOrderRequest> {
    return StepList.startStep(this.openPurchaseOrder).otherSteps(
      this.awaitSupplierAnswer,
      this.handOffToFulfilment,
      this.recordHandOffFailure,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [status, outcome, outcomeNote, fulfilmentReference],
      channels: [confirmations, declines, cancellations],
    };
  }

  // RPCs only publish. The waiting Step decides; an answer after the decision changes nothing.
  @rpc({ inputCodec: answerCodec, outputCodec: receiptCodec })
  public confirmPurchaseOrder(context: Context, answer: SupplierAnswer): RPCResult<AnswerReceipt> {
    const decided = outcome.get(context);
    if (decided !== undefined) return { output: { accepted: false, outcome: decided } };
    confirmations.publish(context, answer);
    return { output: { accepted: true, outcome: PENDING } };
  }

  @rpc({ inputCodec: answerCodec, outputCodec: receiptCodec })
  public declinePurchaseOrder(context: Context, answer: SupplierAnswer): RPCResult<AnswerReceipt> {
    const decided = outcome.get(context);
    if (decided !== undefined) return { output: { accepted: false, outcome: decided } };
    declines.publish(context, answer);
    return { output: { accepted: true, outcome: PENDING } };
  }

  @rpc({ inputCodec: cancellationCodec, outputCodec: receiptCodec })
  public cancelPurchaseOrder(context: Context, cancellation: BuyerCancellation): RPCResult<AnswerReceipt> {
    const decided = outcome.get(context);
    if (decided !== undefined) return { output: { accepted: false, outcome: decided } };
    cancellations.publish(context, cancellation);
    return { output: { accepted: true, outcome: PENDING } };
  }
}

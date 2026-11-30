import {
  Attribute, Channel, StepList, booleanCodec, Timer, Wait, declareRPCMethod, forceFail,
  doubleCodec, goTo, gracefulComplete, jsonCodec, optionalCodec, stringCodec, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { OutcomeArchive } from "./archive.js";
import { FulfilmentRejectedError, FulfilmentService } from "./fulfilment.js";
import { orderState, type OrderAction, type Outcome } from "./order.js";

export const RESPONSE_WINDOW_MS = 48 * 60 * 60 * 1000;

export const responseDeadline = new Attribute("responseDeadlineMs", doubleCodec);
export const orderNumber = new Attribute("purchaseOrderNumber", stringCodec);
export const orderOutcome = new Attribute("outcome", optionalCodec(jsonCodec<Outcome>()));
export const fulfilmentNumber = new Attribute("fulfilmentNumber", stringCodec);
const pendingDecline = new Attribute("pendingDecline", optionalCodec(jsonCodec<{
  atMs: number;
  note: string;
}>()));
const decisionWake = new Channel("decisionWake", stringCodec);

const decisionOptions: StepOptions = {
  executeLockAttributes: [orderOutcome.lock()],
  executeMethodTimeoutMs: 5_000,
  executeRetry: { maximumAttempts: 5, totalDurationMs: 30_000 },
};

function remainingTimerMs(untilMs: number): number {
  // The SDK serializes Timer durations in whole seconds.
  return Math.ceil(Math.max(0, untilMs - Date.now()) / 1000) * 1000;
}

// dex:group group-id:response group-label:"Supplier response"
// dex:explanation text:"Wait for an admitted action or for the 48-hour deadline."
class AwaitSupplierResponse implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepOptions(): StepOptions { return decisionOptions; }

  getStepType(): string { return "AwaitSupplierResponse"; }

  waitFor(context: Context): Wait {
    return Wait.anyOf(
      Timer.byDuration(remainingTimerMs(responseDeadline.get(context)), "supplier-deadline"),
      decisionWake.forOne(),
    );
  }

  execute(context: Context, _input: void): StepDecision {
    if (orderOutcome.get(context)) {
      return goTo(FinalizePurchaseOrder, undefined);
    }
    const decline = pendingDecline.get(context);
    if (decline) {
      return goTo(SettleDecline, undefined);
    }
    if (!context.hasTimerFired()) {
      throw new Error("Response wait ended without an admitted action or deadline");
    }
    orderOutcome.set(context, { status: "cancelled", reason: "deadline" });
    return goTo(FinalizePurchaseOrder, undefined);
  }
}

// dex:group group-id:response group-label:"Supplier response"
// dex:explanation text:"Allow a confirmation admitted in the same millisecond to take precedence."
class SettleDecline implements Step<void> {
  getStepOptions(): StepOptions { return decisionOptions; }

  getStepType(): string { return "SettleDecline"; }

  waitFor(context: Context): Wait {
    const decline = pendingDecline.get(context);
    if (orderOutcome.get(context) || !decline) {
      return Wait.skipImmediately();
    }
    return Wait.until(Timer.byDuration(remainingTimerMs(decline.atMs + 1), "decline-tie"));
  }

  execute(context: Context): StepDecision {
    if (!orderOutcome.get(context)) {
      const decline = pendingDecline.get(context);
      if (!decline) throw new Error("Missing admitted decline");
      orderOutcome.set(context, { status: "declined", note: decline.note });
      pendingDecline.delete(context);
    }
    return goTo(FinalizePurchaseOrder, undefined);
  }
}

// dex:group group-id:finalize group-label:"Finalize order"
// dex:explanation text:"Archive the final outcome and close orders that will not be fulfilled."
class FinalizePurchaseOrder implements Step<void> {
  constructor(private readonly archive: OutcomeArchive) {}

  getStepType(): string { return "FinalizePurchaseOrder"; }

  execute(context: Context): StepDecision {
    const number = orderNumber.get(context);
    const outcome = orderOutcome.get(context);
    if (!outcome) throw new Error("Missing final purchase order outcome");
    this.archive.recordOutcome(number, outcome);
    if (outcome.status === "confirmed") {
      return goTo(HandOffToFulfilment, undefined);
    }
    return gracefulComplete(orderState(number, outcome));
  }
}

// dex:group group-id:finalize group-label:"Finalize order"
// dex:explanation text:"Send the confirmed order to fulfilment and retain its receipt."
class HandOffToFulfilment implements Step<void> {
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 15_000 }; }

  constructor(private readonly service: FulfilmentService, private readonly archive: OutcomeArchive) {}

  getStepType(): string { return "HandOffToFulfilment"; }

  async execute(context: Context): Promise<StepDecision> {
    const number = orderNumber.get(context);
    const outcome = orderOutcome.get(context);
    let receipt = this.archive.read(number)?.fulfilment_number;
    if (!receipt) {
      try {
        receipt = await this.service.handoff(number, context.cancellationSignal);
      } catch (error) {
        if (error instanceof FulfilmentRejectedError) {
          return forceFail(error.message);
        }
        throw error;
      }
      receipt = this.archive.recordReceipt(number, receipt);
    }
    fulfilmentNumber.set(context, receipt);
    return gracefulComplete(orderState(number, outcome, receipt));
  }
}

export class PurchaseOrderFlow implements Flow<void> {
  private readonly awaitSupplierResponse = new AwaitSupplierResponse();
  private readonly settleDecline = new SettleDecline();
  private readonly finalizePurchaseOrder: FinalizePurchaseOrder;
  private readonly handOffToFulfilment: HandOffToFulfilment;

  constructor(
    service: FulfilmentService,
    archive: OutcomeArchive,
    private readonly now: () => number = Date.now,
  ) {
    this.finalizePurchaseOrder = new FinalizePurchaseOrder(archive);
    this.handOffToFulfilment = new HandOffToFulfilment(service, archive);
  }

  getFlowType(): string { return "PurchaseOrder"; }

  getSteps(): StepList<void> {
    return StepList.startStep<void>(this.awaitSupplierResponse)
      .otherSteps(this.settleDecline, this.finalizePurchaseOrder, this.handOffToFulfilment);
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [orderNumber, responseDeadline, orderOutcome, pendingDecline, fulfilmentNumber],
      channels: [decisionWake],
    };
  }

  submitAction(context: Context, input: OrderAction): RPCResult<boolean> {
    const now = this.now;
    const atMs = now();
    if (orderOutcome.get(context) || atMs >= responseDeadline.get(context)) {
      return { output: false };
    }

    const decline = pendingDecline.get(context);
    if (decline) {
      if (input.action !== "confirm" || atMs !== decline.atMs) {
        return { output: false };
      }
      orderOutcome.set(context, { status: "confirmed", note: input.note });
      pendingDecline.delete(context);
      return { output: true };
    }

    switch (input.action) {
      case "decline":
        pendingDecline.set(context, { atMs, note: input.note });
        break;
      case "confirm":
        orderOutcome.set(context, { status: "confirmed", note: input.note });
        break;
      case "cancel":
        orderOutcome.set(context, { status: "cancelled", reason: "buyer" });
        break;
    }
    decisionWake.publish(context, input.action);
    return { output: true };
  }
}

declareRPCMethod(PurchaseOrderFlow, "submitAction", {
  inputCodec: jsonCodec<OrderAction>(),
  outputCodec: booleanCodec,
  lockAttributes: [orderOutcome.lock()],
  timeoutMs: 5_000,
});

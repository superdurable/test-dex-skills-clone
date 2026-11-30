import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, forceComplete, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { FulfilmentService } from "./fulfilment.js";
import { actionBatchCodec, type OrderActionBatch, type OrderState } from "./order.js";

export const RESPONSE_WINDOW_MS = 48 * 60 * 60 * 1000;
export const DEADLINE_TIMER_ID = "supplier-response-deadline";
export const orderState = new Attribute("purchase-order-state", jsonCodec<OrderState>({
  typeName: "OrderState",
}));

function currentOrder(context: Context): OrderState {
  const order = orderState.get(context);
  if (!order) throw new Error("Missing initial purchase order state");
  return order;
}

function deadlineAt(context: Context): number {
  return context.flowStartedAt.getTime() + RESPONSE_WINDOW_MS;
}

function deadlineCancellation(orderNumber: string): OrderState {
  return { purchase_order_number: orderNumber, status: "cancelled", reason: "deadline" };
}

// dex:group group-id:response group-label:"Supplier response"
// dex:explanation text:"Wait for the response deadline and cancel the order if it is still waiting."
class AwaitSupplierResponse implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "AwaitSupplierResponse";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [orderState.lock()], executeDurability: "sync" };
  }

  waitFor(context: Context): Wait {
    const remainingSeconds = Math.max(0, Math.ceil((deadlineAt(context) - Date.now()) / 1000));
    return Wait.until(Timer.byDuration(remainingSeconds * 1000, DEADLINE_TIMER_ID));
  }

  execute(context: Context, _input: void): StepDecision {
    const order = currentOrder(context);
    if (order.status !== "waiting") return deadEnd();
    if (!context.hasTimerFired()) throw new Error("Expected the response deadline Timer");
    const cancelled = deadlineCancellation(order.purchase_order_number);
    orderState.set(context, cancelled);
    return forceComplete(cancelled);
  }
}

// dex:group group-id:close group-label:"Close order"
// dex:explanation text:"Close the purchase order after a decline or cancellation."
class CloseOrder implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "CloseOrder";
  }

  execute(context: Context): StepDecision {
    return forceComplete(currentOrder(context));
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Send the confirmed purchase order to the fulfilment service and store its number."
class HandOffConfirmedOrder implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly fulfilment: FulfilmentService) {}

  getStepType(): string {
    return "HandOffConfirmedOrder";
  }

  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(RecordHandoffFailure),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const order = currentOrder(context);
    if (order.status !== "confirmed") throw new Error("Expected a confirmed purchase order");
    const number = await this.fulfilment.handOff(order.purchase_order_number, context.cancellationSignal);
    const completed: OrderState = {
      ...order,
      fulfilment: { status: "handed_off", fulfilment_number: number },
    };
    orderState.set(context, completed);
    return forceComplete(completed);
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Record that the fulfilment handoff needs review while preserving confirmation."
class RecordHandoffFailure implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "RecordHandoffFailure";
  }

  execute(context: Context): StepDecision {
    const order = currentOrder(context);
    if (order.status !== "confirmed") throw new Error("Expected a confirmed purchase order");
    const needsReview: OrderState = { ...order, fulfilment: { status: "needs_review" } };
    orderState.set(context, needsReview);
    return forceComplete(needsReview);
  }
}

const priority = { cancel: 0, confirm: 1, decline: 2 } as const;

export class PurchaseOrderFlow implements Flow<void> {
  private readonly awaitSupplierResponse = new AwaitSupplierResponse();
  private readonly closeOrder = new CloseOrder();
  private readonly handOffConfirmedOrder: HandOffConfirmedOrder;
  private readonly recordHandoffFailure = new RecordHandoffFailure();

  constructor(fulfilment: FulfilmentService) {
    this.handOffConfirmedOrder = new HandOffConfirmedOrder(fulfilment);
  }

  getFlowType(): string {
    return "PurchaseOrderFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.awaitSupplierResponse).otherSteps(
      this.closeOrder, this.handOffConfirmedOrder, this.recordHandoffFailure,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderState] };
  }

  @rpc({ inputCodec: actionBatchCodec, lockAttributes: [orderState.lock()] })
  applyOrderActions(context: Context, batch: OrderActionBatch): RPCResult<OrderState> {
    const order = currentOrder(context);
    if (order.status !== "waiting") return { output: order };

    const orderNumber = order.purchase_order_number;
    const cutoff = deadlineAt(context);
    let decided: OrderState;
    if (Date.now() >= cutoff || batch.receivedAt >= cutoff) {
      decided = deadlineCancellation(orderNumber);
    } else {
      const [winner] = batch.actions.toSorted((a, b) => priority[a.kind] - priority[b.kind]);
      if (!winner) throw new Error("Expected at least one purchase order action");
      switch (winner.kind) {
        case "cancel":
          decided = {
            purchase_order_number: orderNumber, status: "cancelled", reason: "buyer", note: winner.note,
          };
          break;
        case "confirm":
          if (winner.note === undefined) throw new Error("Missing confirmation note");
          decided = {
            purchase_order_number: orderNumber, status: "confirmed", note: winner.note,
            fulfilment: { status: "pending" },
          };
          break;
        case "decline":
          if (winner.note === undefined) throw new Error("Missing decline note");
          decided = { purchase_order_number: orderNumber, status: "declined", note: winner.note };
          break;
      }
    }

    orderState.set(context, decided);
    if (decided.status === "confirmed") {
      return {
        output: decided,
        cancelingSteps: [this.awaitSupplierResponse],
        nextSteps: [StepMovement.of(this.handOffConfirmedOrder, undefined)],
      };
    }
    return {
      output: decided,
      cancelingSteps: [this.awaitSupplierResponse],
      nextSteps: [StepMovement.of(this.closeOrder, undefined)],
    };
  }
}

import {
  Attribute, Channel, ExecuteFailure, StepList, Timer, Wait,
  goTo, gracefulComplete, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { FulfilmentService } from "./fulfilment.js";

type OrderKey = { purchase_order_number: string };
type CancelReason = "buyer_cancelled" | "response_timeout";

export type OrderState = OrderKey & (
  | { status: "waiting" }
  | { status: "declined"; note: string }
  | { status: "cancelled"; reason: CancelReason }
  | { status: "confirmed"; note: string; fulfilment_status: "pending" | "needs_attention" }
  | { status: "confirmed"; note: string; fulfilment_status: "handed_off"; fulfilment_number: string }
);

export type OrderAction =
  | { kind: "confirm" | "decline"; note: string }
  | { kind: "cancel" };

export type OrderDecision = { state: OrderState; winner: number | null };

const responseWindowMs = 48 * 60 * 60 * 1000;
const responseDeadline = (context: Context): number =>
  context.flowStartedAt.getTime() + responseWindowMs;

export const orderState = new Attribute("orderState", jsonCodec<OrderState>());
const decisionRecorded = new Channel("decisionRecorded", voidCodec);
const decisionLock = orderState.lock();

function currentOrder(context: Context): OrderState {
  const state = orderState.get(context);
  if (!state) throw new Error("Purchase order state must be initialized at start");
  return state;
}

function cancelled(state: OrderState, reason: CancelReason): OrderState {
  return { purchase_order_number: state.purchase_order_number, status: "cancelled", reason };
}

function selectWinner(actions: readonly OrderAction[]): number {
  if (actions[0].kind !== "decline") return 0;
  const confirmation = actions.findIndex(({ kind }) => kind === "confirm");
  return confirmation < 0 ? 0 : confirmation;
}

// dex:group group-id:decision group-label:"Supplier decision"
// dex:explanation text:"Wait for an order decision or cancel the order when the response deadline expires."
class AwaitOrderDecision implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "AwaitOrderDecision";
  }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [decisionLock],
      executeDurability: "sync",
    };
  }

  waitFor(context: Context): Wait {
    const remainingMs = Math.max(0, responseDeadline(context) - Date.now());
    return Wait.anyOf(
      decisionRecorded.forOne(),
      Timer.byDuration(Math.ceil(remainingMs / 1000) * 1000, "supplier-response-deadline"),
    );
  }

  execute(context: Context, _input: void): StepDecision {
    const state = currentOrder(context);
    if (state.status === "confirmed") return goTo(HandOffToFulfilment, undefined);
    if (state.status !== "waiting") return gracefulComplete(state);

    if (!context.hasTimerFired()) throw new Error("Decision wake-up requires a committed outcome");
    const expired = cancelled(state, "response_timeout");
    orderState.set(context, expired);
    return gracefulComplete(expired);
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Send the confirmed purchase order to fulfilment and record its reference."
class HandOffToFulfilment implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly fulfilment: FulfilmentService) {}

  getStepType(): string {
    return "HandOffToFulfilment";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      heartbeatTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 120_000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RecordFulfilmentFailure),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const state = currentOrder(context);
    if (state.status !== "confirmed") throw new Error("Fulfilment requires confirmation");
    const fulfilmentNumber = await this.fulfilment.handOff(
      state.purchase_order_number,
      context.cancellationSignal,
    );
    if (fulfilmentNumber === undefined) {
      const failed = { ...state, fulfilment_status: "needs_attention" } as const;
      orderState.set(context, failed);
      return gracefulComplete(failed);
    }
    const handedOff = {
      ...state,
      fulfilment_status: "handed_off",
      fulfilment_number: fulfilmentNumber,
    } as const;
    orderState.set(context, handedOff);
    return gracefulComplete(handedOff);
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Record that a confirmed order needs attention after fulfilment retries are exhausted."
class RecordFulfilmentFailure implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "RecordFulfilmentFailure";
  }

  execute(context: Context): StepDecision {
    const state = currentOrder(context);
    if (state.status !== "confirmed") throw new Error("Fulfilment requires confirmation");
    const failed = { ...state, fulfilment_status: "needs_attention" } as const;
    orderState.set(context, failed);
    console.error("Fulfilment needs attention", state.purchase_order_number, context.recoveryError?.detail);
    return gracefulComplete(failed);
  }
}

export class PurchaseOrder implements Flow<void> {
  private readonly awaitOrderDecision = new AwaitOrderDecision();
  private readonly handOffToFulfilment: HandOffToFulfilment;
  private readonly recordFulfilmentFailure = new RecordFulfilmentFailure();

  constructor(fulfilment: FulfilmentService) {
    this.handOffToFulfilment = new HandOffToFulfilment(fulfilment);
  }

  getFlowType(): string {
    return "PurchaseOrder";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.awaitOrderDecision).otherSteps(
      this.handOffToFulfilment,
      this.recordFulfilmentFailure,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderState], channels: [decisionRecorded] };
  }

  @rpc({ lockAttributes: [decisionLock] })
  decide(context: Context, actions: readonly OrderAction[]): RPCResult<OrderDecision> {
    const state = currentOrder(context);
    if (state.status !== "waiting" || actions.length === 0) {
      return { output: { state, winner: null } };
    }

    let decision: OrderDecision;
    if (Date.now() >= responseDeadline(context)) {
      decision = { state: cancelled(state, "response_timeout"), winner: null };
    } else {
      const winner = selectWinner(actions);
      const action = actions[winner];
      switch (action.kind) {
        case "confirm":
          decision = { winner, state: {
            ...state, status: "confirmed", note: action.note, fulfilment_status: "pending",
          } };
          break;
        case "decline":
          decision = { winner, state: { ...state, status: "declined", note: action.note } };
          break;
        case "cancel":
          decision = { winner, state: cancelled(state, "buyer_cancelled") };
          break;
      }
    }

    orderState.set(context, decision.state);
    decisionRecorded.publish(context, undefined);
    return { output: decision };
  }
}

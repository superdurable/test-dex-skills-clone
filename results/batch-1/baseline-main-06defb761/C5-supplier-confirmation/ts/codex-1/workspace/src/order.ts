import { Attribute, Channel, Timer, Wait, StepList, declareRPCMethod, gracefulComplete, goTo, stringCodec, jsonCodec, type Context, type Flow, type Step, type StepDecision, type StepOptions, type PersistenceSchema, type RPCResult } from '@superdurable/dex';

export type Status = 'waiting' | 'confirmed' | 'declined' | 'cancelled';
export interface OrderState { status: Status; note?: string; }
export const state = new Attribute('order-state', jsonCodec<OrderState>());
const changed = new Channel('order-changed', stringCodec);
const WINDOW_MS = 48 * 60 * 60 * 1000;

// dex:group group-id:answer group-label:"Supplier answer"
// dex:explanation text:"Wait for an answer, buyer cancellation, or the deadline."
class AwaitAnswer implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return 'AwaitAnswer'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()] }; }
  waitFor(context: Context): Wait {
    const remaining = Math.max(0, context.flowStartedAt.getTime() + WINDOW_MS - Date.now());
    return Wait.anyOf(changed.forOne(), Timer.byDuration(remaining, 'answer-deadline'));
  }
  execute(context: Context, orderId: string): StepDecision {
    let current = state.get(context);
    if (!current || current.status === 'waiting') {
      current = { status: 'cancelled', note: 'Supplier response deadline expired' };
      state.set(context, current);
    }
    if (current.status === 'confirmed') return goTo(FulfilOrder, orderId);
    return gracefulComplete(current.status);
  }
}

// Fixed-result stand-in for the fulfilment service. A real implementation must
// honor the idempotency key, timeout, and reconcile uncertain results.
export async function handToFulfilment(_orderId: string, _idempotencyKey: string): Promise<'accepted'> { return 'accepted'; }

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hand a confirmed order to fulfilment."
class FulfilOrder implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return 'FulfilOrder'; }
  async execute(context: Context, orderId: string): Promise<StepDecision> {
    await handToFulfilment(orderId, `${context.flowId}:fulfil`);
    return gracefulComplete('confirmed');
  }
}

export class PurchaseOrderFlow implements Flow<string> {
  private readonly awaitAnswer = new AwaitAnswer();
  private readonly fulfilOrder = new FulfilOrder();
  getFlowType() { return 'PurchaseOrderFlow'; }
  getSteps() { return StepList.startStep(this.awaitAnswer).otherSteps(this.fulfilOrder); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [changed] }; }
  private decide(context: Context, status: 'confirmed' | 'declined' | 'cancelled', note: string): RPCResult<OrderState> {
    const old = state.get(context) ?? { status: 'waiting' as const };
    if (old.status !== 'waiting') return { output: old };
    const result: OrderState = Date.now() >= context.flowStartedAt.getTime() + WINDOW_MS
      ? { status: 'cancelled', note: 'Supplier response deadline expired' }
      : { status, note };
    state.set(context, result);
    changed.publish(context, result.status);
    return { output: result };
  }
  confirmOrder(context: Context, note: string): RPCResult<OrderState> { return this.decide(context, 'confirmed', note); }
  declineOrder(context: Context, note: string): RPCResult<OrderState> { return this.decide(context, 'declined', note); }
  cancelOrder(context: Context, note: string): RPCResult<OrderState> { return this.decide(context, 'cancelled', note); }
}
for (const name of ['confirmOrder', 'declineOrder', 'cancelOrder'] as const) {
  declareRPCMethod(PurchaseOrderFlow, name, { inputCodec: stringCodec, lockAttributes: [state.lock()] });
}

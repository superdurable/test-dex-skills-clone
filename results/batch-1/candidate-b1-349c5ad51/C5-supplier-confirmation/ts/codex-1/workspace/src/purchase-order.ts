import { Attribute, Channel, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, StepList, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec } from '@superdurable/dex';

export interface PurchaseOrder { orderId: string; supplierId: string; }
export interface Outcome { status: 'confirmed' | 'declined' | 'cancelled'; note?: string; reason?: 'supplier' | 'buyer' | 'deadline'; }
const orderCodec = jsonCodec<PurchaseOrder>({ typeName: 'PurchaseOrder', decode(value) {
  const v = value as PurchaseOrder;
  if (!v || typeof v.orderId !== 'string' || !v.orderId.trim() || typeof v.supplierId !== 'string' || !v.supplierId.trim()) throw new TypeError('orderId and supplierId are required');
  return v;
}});
const outcomeCodec = jsonCodec<Outcome>();
export const outcome = new Attribute('outcome', outcomeCodec);
const confirmations = new Channel('confirmations', stringCodec);
const declines = new Channel('declines', stringCodec);
const cancellations = new Channel('buyer-cancellations', stringCodec);

// Fixed-result stand-ins. A real service must accept the supplied idempotency key.
export async function handToFulfilment(_order: PurchaseOrder, _key: string): Promise<string> { return 'accepted'; }
export async function closePurchaseOrder(_order: PurchaseOrder, _key: string): Promise<string> { return 'closed'; }

// dex:group group-id:decision group-label:"Supplier decision"
// dex:explanation text:"Wait for a supplier answer, buyer cancellation, or the deadline."
class AwaitAnswer implements Step<PurchaseOrder> {
  readonly inputCodec = orderCodec;
  getStepType(): string { return 'AwaitAnswer'; }
  waitFor(): Wait { return Wait.anyOf(confirmations.forOne(), declines.forOne(), cancellations.forOne(), Timer.byDuration(48 * 60 * 60_000, 'answer-deadline')); }
  execute(ctx: Context, order: PurchaseOrder): StepDecision {
    if (ctx.hasTimerFired()) {
      outcome.set(ctx, { status: 'cancelled', reason: 'deadline' });
      return goTo(CloseOrder, order);
    }
    const [confirmed] = confirmations.results(ctx);
    if (confirmed !== undefined) {
      outcome.set(ctx, { status: 'confirmed', note: confirmed, reason: 'supplier' });
      return goTo(FulfilOrder, order);
    }
    const [declined] = declines.results(ctx);
    if (declined !== undefined) {
      outcome.set(ctx, { status: 'declined', note: declined, reason: 'supplier' });
      return goTo(CloseOrder, order);
    }
    const [cancelled] = cancellations.results(ctx);
    if (cancelled !== undefined) {
      outcome.set(ctx, { status: 'cancelled', note: cancelled, reason: 'buyer' });
      return goTo(CloseOrder, order);
    }
    throw new Error('Decision wait completed without a winning condition');
  }
}
// dex:group group-id:completion group-label:"Complete order"
// dex:explanation text:"Hand a confirmed purchase order to fulfilment."
class FulfilOrder implements Step<PurchaseOrder> {
  readonly inputCodec = orderCodec;
  getStepType(): string { return 'FulfilOrder'; }
  getStepOptions() { return { executeMethodTimeoutMs: 10_000 }; }
  async execute(ctx: Context, order: PurchaseOrder): Promise<StepDecision> {
    await handToFulfilment(order, `${ctx.flowId}:fulfil`);
    return gracefulComplete('confirmed');
  }
}
// dex:group group-id:completion group-label:"Complete order"
// dex:explanation text:"Close a declined or cancelled purchase order."
class CloseOrder implements Step<PurchaseOrder> {
  readonly inputCodec = orderCodec;
  getStepType(): string { return 'CloseOrder'; }
  getStepOptions() { return { executeMethodTimeoutMs: 10_000 }; }
  async execute(ctx: Context, order: PurchaseOrder): Promise<StepDecision> {
    await closePurchaseOrder(order, `${ctx.flowId}:close`);
    return gracefulComplete(outcome.get(ctx)?.status ?? 'unknown');
  }
}
export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly awaitAnswer = new AwaitAnswer();
  private readonly fulfilOrder = new FulfilOrder();
  private readonly closeOrder = new CloseOrder();
  getFlowType(): string { return 'PurchaseOrderFlow'; }
  getSteps(): StepList<PurchaseOrder> { return StepList.startStep(this.awaitAnswer).otherSteps(this.fulfilOrder, this.closeOrder); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [outcome], channels: [confirmations, declines, cancellations] }; }
  confirmOrder(ctx: Context, note: string): void { confirmations.publish(ctx, note); }
  declineOrder(ctx: Context, note: string): void { declines.publish(ctx, note); }
  cancelOrder(ctx: Context, note: string): void { cancellations.publish(ctx, note); }
}
declareRPCMethod(PurchaseOrderFlow, 'confirmOrder', { inputCodec: stringCodec });
declareRPCMethod(PurchaseOrderFlow, 'declineOrder', { inputCodec: stringCodec });
declareRPCMethod(PurchaseOrderFlow, 'cancelOrder', { inputCodec: stringCodec });

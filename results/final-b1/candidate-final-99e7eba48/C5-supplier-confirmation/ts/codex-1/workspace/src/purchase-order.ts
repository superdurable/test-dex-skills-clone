import { Attribute, Channel, Timer, Wait, StepList, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

export interface PurchaseOrder { orderId: string; supplierId: string; goods: string }
export interface Outcome { status: 'confirmed' | 'declined' | 'cancelled'; note: string; reason?: 'buyer' | 'timeout' }
const orderCodec = jsonCodec<PurchaseOrder>({ typeName: 'PurchaseOrder', decode(v) { const x = v as PurchaseOrder; if (!x || typeof x.orderId !== 'string' || typeof x.supplierId !== 'string' || typeof x.goods !== 'string') throw new TypeError('Invalid purchase order'); return x; } });
const outcomeCodec = jsonCodec<Outcome>();
export const orderState = new Attribute('order', orderCodec);
export const outcomeState = new Attribute('outcome', outcomeCodec);
const confirmations = new Channel('confirmations', stringCodec);
const declines = new Channel('declines', stringCodec);
const cancellations = new Channel('buyer-cancellations', stringCodec);

// dex:group group-id:decision group-label:"Supplier decision"
// dex:explanation text:"Records the purchase order and begins waiting for a response."
class RecordPurchaseOrder implements Step<PurchaseOrder> {
  readonly inputCodec = orderCodec;
  getStepType() { return 'RecordPurchaseOrder'; }
  execute(ctx: Context, order: PurchaseOrder): StepDecision { orderState.set(ctx, order); return goTo(AwaitSupplierResponse, undefined); }
}

// dex:group group-id:decision group-label:"Supplier decision"
// dex:explanation text:"Selects the first response, buyer cancellation, or expiry."
class AwaitSupplierResponse implements Step<void> {
  getStepType() { return 'AwaitSupplierResponse'; }
  waitFor(): Wait { return Wait.anyOf(confirmations.forOne(), declines.forOne(), cancellations.forOne(), Timer.byDuration(48 * 60 * 60_000, 'supplier-deadline')); }
  execute(ctx: Context): StepDecision {
    let outcome: Outcome;
    if (ctx.hasTimerFired()) outcome = { status: 'cancelled', note: '', reason: 'timeout' };
    else {
      const [confirmation] = confirmations.results(ctx);
      const [decline] = declines.results(ctx);
      const [cancel] = cancellations.results(ctx);
      if (confirmation !== undefined) outcome = { status: 'confirmed', note: confirmation };
      else if (decline !== undefined) outcome = { status: 'declined', note: decline };
      else if (cancel !== undefined) outcome = { status: 'cancelled', note: cancel, reason: 'buyer' };
      else throw new Error('Decision wait returned without a winner');
    }
    outcomeState.set(ctx, outcome);
    if (outcome.status === 'confirmed') return goTo(HandToFulfilment, outcome);
    return goTo(ClosePurchaseOrder, outcome);
  }
}

// Fixed stand-ins for external services. A real service must use the stable key for idempotency.
function fulfilOrder(_order: PurchaseOrder, _key: string): string { return 'fulfilled'; }
function closeOrder(_order: PurchaseOrder, _key: string): string { return 'closed'; }

// dex:group group-id:completion group-label:"Completion"
// dex:explanation text:"Hands a confirmed order to fulfilment."
class HandToFulfilment implements Step<Outcome> {
  readonly inputCodec = outcomeCodec;
  getStepType() { return 'HandToFulfilment'; }
  execute(ctx: Context, outcome: Outcome): StepDecision { fulfilOrder(orderState.get(ctx)!, `${ctx.flowId}:fulfil`); return gracefulComplete(outcome); }
}

// dex:group group-id:completion group-label:"Completion"
// dex:explanation text:"Closes a declined or cancelled order."
class ClosePurchaseOrder implements Step<Outcome> {
  readonly inputCodec = outcomeCodec;
  getStepType() { return 'ClosePurchaseOrder'; }
  execute(ctx: Context, outcome: Outcome): StepDecision { closeOrder(orderState.get(ctx)!, `${ctx.flowId}:close`); return gracefulComplete(outcome); }
}

export class PurchaseOrderFlow implements Flow<PurchaseOrder> {
  private readonly record = new RecordPurchaseOrder();
  private readonly wait = new AwaitSupplierResponse();
  private readonly fulfil = new HandToFulfilment();
  private readonly close = new ClosePurchaseOrder();
  getFlowType() { return 'PurchaseOrderFlow'; }
  getSteps() { return StepList.startStep(this.record).otherSteps(this.wait, this.fulfil, this.close); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [orderState, outcomeState], channels: [confirmations, declines, cancellations] }; }
  confirmPurchaseOrder(ctx: Context, note: string): void { confirmations.publish(ctx, note); }
  declinePurchaseOrder(ctx: Context, note: string): void { declines.publish(ctx, note); }
  cancelPurchaseOrder(ctx: Context, note: string): void { cancellations.publish(ctx, note); }
}
declareRPCMethod(PurchaseOrderFlow, 'confirmPurchaseOrder', { inputCodec: stringCodec });
declareRPCMethod(PurchaseOrderFlow, 'declinePurchaseOrder', { inputCodec: stringCodec });
declareRPCMethod(PurchaseOrderFlow, 'cancelPurchaseOrder', { inputCodec: stringCodec });

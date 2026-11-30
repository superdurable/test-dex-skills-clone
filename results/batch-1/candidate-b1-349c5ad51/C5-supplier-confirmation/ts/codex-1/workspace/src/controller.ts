import { createHash } from 'node:crypto';
import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { outcome, PurchaseOrderFlow, type PurchaseOrder } from './purchase-order.js';

/** A trusted boundary: authenticate and authorize buyer/supplier before calling these methods. */
export class PurchaseOrderController {
  constructor(private readonly client: Client, private readonly flow: PurchaseOrderFlow) {}
  async start(order: PurchaseOrder): Promise<string> {
    if (!order.orderId?.trim() || !order.supplierId?.trim()) throw new TypeError('orderId and supplierId are required');
    const id = this.id(order.orderId);
    const requestId = createHash('sha256').update(JSON.stringify([order.orderId, order.supplierId])).digest('hex');
    await this.client.startFlow(this.flow, id, order, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
    return id;
  }
  async confirm(orderId: string, note: string) { return this.send(orderId, note, this.flow.confirmOrder); }
  async decline(orderId: string, note: string) { return this.send(orderId, note, this.flow.declineOrder); }
  async cancel(orderId: string, note = '') { return this.send(orderId, note, this.flow.cancelOrder); }
  async read(orderId: string) {
    const [result] = await this.client.getAttributes(this.id(orderId), outcome);
    return result ?? { status: 'waiting' as const };
  }
  private id(orderId: string): string { if (!orderId.trim()) throw new TypeError('orderId is required'); return `purchase-order-${createHash('sha256').update(orderId).digest('hex')}`; }
  private async send(orderId: string, note: string, rpc: (ctx: import('@superdurable/dex').Context, note: string) => void) {
    if (typeof note !== 'string' || note.length > 500) throw new TypeError('note must be at most 500 characters');
    try { await this.client.invokeRPC(rpc, this.id(orderId), note); return { accepted: true }; }
    catch (error) {
      if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) return { accepted: false, outcome: await this.read(orderId) };
      throw error;
    }
  }
}

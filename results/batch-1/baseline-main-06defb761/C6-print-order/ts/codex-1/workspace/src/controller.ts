import { createHash } from 'node:crypto';
import { Client, FlowNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { PrintOrderFlow, summary, validateOrder, type Order } from './order.js';

export class OrderController {
  constructor(private readonly client: Client, private readonly flow: PrintOrderFlow) {}
  async startOrder(orderId: string, input: Order): Promise<string> {
    if (!orderId.trim()) throw new TypeError('orderId is required');
    const order = validateOrder(input);
    const flowId = `print-order-${createHash('sha256').update(orderId).digest('hex')}`;
    const digest = createHash('sha256').update(JSON.stringify(order)).digest('hex');
    await this.client.startFlow(this.flow, flowId, order, {requestId: `start:${digest}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW});
    return flowId;
  }
  async readOrder(flowId: string) {
    try {
      const [packingSummary] = await this.client.getAttributes(flowId, summary);
      if (packingSummary) return {status: 'ready' as const, packingSummary};
      const info = await this.client.describeFlow(flowId);
      if (info.status === 'running') return {status: 'rendering' as const};
      // Re-read after describing: the last Step can commit between the two calls.
      const [finishedSummary] = await this.client.getAttributes(flowId, summary);
      if (finishedSummary) return {status: 'ready' as const, packingSummary: finishedSummary};
      return {status: 'failed' as const, flowStatus: info.status};
    } catch (error) {
      if (error instanceof FlowNotFoundError) return {status: 'not-found' as const};
      throw error;
    }
  }
}

import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { PhotoOrderFlow, status, summary, type Order } from './order.js';

export async function openController(serverAddress = '127.0.0.1:8801') {
  const flow = new PhotoOrderFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress, pull: { maxConcurrentTasks: 201, reservedRpcTasks: 0 } });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return {
    async startOrder(orderId: string, order: Order): Promise<string> {
      if (!orderId.trim()) throw new TypeError('orderId is required');
      const flowId = `photo-order-${orderId}`;
      const requestId = createHash('sha256').update(JSON.stringify(order)).digest('hex');
      try { await client.startFlow(flow, flowId, order, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }); }
      catch (error) { if (error instanceof FlowAlreadyStartedError) throw new Error(`Order ID ${orderId} already belongs to a different request`, { cause: error }); throw error; }
      return flowId;
    },
    async readOrder(flowId: string) {
      const [state, packingSummary] = await client.getAttributes(flowId, status, summary);
      return { status: state ?? 'starting', packingSummary };
    },
    async waitForOrder(flowId: string, timeoutMs = 30_000) { return client.waitForFlow(flowId, timeoutMs); },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

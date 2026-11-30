import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { PurchaseOrderFlow, state, type OrderState } from './order.js';

export async function startController(serverAddress = '127.0.0.1:8801', cacheDirectory = './.dex-cache') {
  const flow = new PurchaseOrderFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  async function read(orderId: string): Promise<OrderState | undefined> {
    try { const [value] = await client.getAttributes(orderId, state); return value; }
    catch (error) { if (error instanceof FlowNotFoundError) return undefined; throw error; }
  }
  async function act(orderId: string, action: 'confirm' | 'decline' | 'cancel', note: string): Promise<OrderState | undefined> {
    if (typeof note !== 'string' || note.trim().length === 0 || note.length > 500) throw new TypeError('Note must contain 1–500 characters');
    const method = action === 'confirm' ? flow.confirmOrder : action === 'decline' ? flow.declineOrder : flow.cancelOrder;
    for (let attempt = 0; ; attempt++) {
      try { return await client.invokeRPC(method, orderId, note); }
      catch (error) {
        if (error instanceof RpcLockConflictError && attempt < 5) { await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1))); continue; }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return read(orderId);
        throw error;
      }
    }
  }
  return {
    async start(orderId: string) {
      if (!orderId.trim()) throw new TypeError('Order ID is required');
      await client.startFlow(flow, orderId, orderId, { requestId: `start:${orderId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(state, {status: 'waiting'})] });
      return orderId;
    },
    confirm: (id: string, note: string) => act(id, 'confirm', note),
    decline: (id: string, note: string) => act(id, 'decline', note),
    cancel: (id: string, note: string) => act(id, 'cancel', note),
    read,
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

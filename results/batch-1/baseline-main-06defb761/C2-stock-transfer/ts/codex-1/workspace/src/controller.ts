import { Client, FlowNotFoundError, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { status, recovery, TransferFlow, type Transfer, type Warehouse } from './transfer.js';

// Fixed responses stand in for a warehouse service. No external calls occur.
export const fixedWarehouse: Warehouse = {
  async available() { return 100; },
  async apply() {},
  async reverse() {},
};

export async function createController(serverAddress = '127.0.0.1:8801') {
  const flow = new TransferFlow(fixedWarehouse);
  const registry = new Registry([flow]);
  const cache = openBlobCache({directory: '.dex-cache', maxBytes: 64 * 1024 * 1024});
  const worker = new Worker(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); }
  catch (e) { await worker.close(); cache.close(); throw e; }
  const client = new Client(registry, cache, {serverAddress});
  return {
    // Starting is the only user action. Reuse the same ID and payload on retry.
    async start(id: string, input: Transfer) {
      if (!id.trim()) throw new TypeError('id is required');
      await client.startFlow(flow,id,input,{requestId:`start:${id}`,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW,attributes:[InitialAttribute.of(status,'in progress')]});
      return id;
    },
    async read(id: string) {
      try { const [value, reversal] = await client.getAttributes(id,status,recovery); return { status: value, reversal }; }
      catch (e) { if (e instanceof FlowNotFoundError) return undefined; throw e; }
    },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

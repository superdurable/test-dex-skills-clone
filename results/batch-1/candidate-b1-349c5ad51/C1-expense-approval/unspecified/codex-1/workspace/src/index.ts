import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow } from './claim.js';
import { ClaimController } from './controller.js';

export async function startApplication(address = 'localhost:8801') {
  const flow = new ExpenseClaimFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress: address });
  return { controller: new ClaimController(client, flow), client, flow, async close() { await worker.close(); await client.close(); cache.close(); } };
}

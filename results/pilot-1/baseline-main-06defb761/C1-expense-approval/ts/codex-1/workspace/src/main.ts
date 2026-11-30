import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow, type Payroll } from './claim.js';
import { ClaimController } from './controller.js';

// Replace this stub with an idempotent payroll integration. The real service must
// return the original payment number when the same reference is retried.
const payroll: Payroll = async (_claim, _reference, _signal) => 'PAYMENT-FIXED-001';
export async function startApplication() {
  const flow = new ExpenseClaimFlow(payroll, 'finance-director');
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_CACHE_DIR ?? './.dex-cache', maxBytes: 64 << 20 });
  const options = { serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? '127.0.0.1:8801' };
  const worker = new Worker(registry, cache, options);
  const client = new Client(registry, cache, options);
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  return { controller: new ClaimController(client, flow), stop: async () => { await worker.close(); await client.close(); cache.close(); } };
}

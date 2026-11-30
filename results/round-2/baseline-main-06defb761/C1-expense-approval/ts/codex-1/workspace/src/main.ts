import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow, Payroll } from './claim.js';
import { ClaimController } from './controller.js';

// Fixed stand-in for a payroll API. Real payroll must persistently deduplicate the
// reference and return the original payment number on every repeat.
const payroll: Payroll = { async pay(_claim, reference) { return { paymentNumber: `PAY-${reference}` }; } };
export async function startApplication(serverAddress = '127.0.0.1:8801') {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  return { controller: new ClaimController(client, flow), async stop() { await worker.close(); await client.close(); cache.close(); } };
}

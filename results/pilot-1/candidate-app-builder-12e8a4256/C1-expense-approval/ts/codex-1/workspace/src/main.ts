import { randomUUID } from "node:crypto";
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow, type Payroll } from './expense-claim.js';
import { ExpenseController } from './controller.js';

// Stub only: a real payroll adapter must honor the reference as an idempotency key.
export const fixedPayroll: Payroll = async (_claim, reference) => `PAY-${reference}`;
export async function startApplication(serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? '127.0.0.1:8801') {
  const flow = new ExpenseClaimFlow(fixedPayroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE ?? `.dex/blob-cache-${randomUUID()}`, maxBytes: 64 << 20 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  return { controller: new ExpenseController(client, flow), client, flow, async stop() { await worker.close(); await client.close(); cache.close(); } };
}
if (process.argv[1]?.endsWith('/main.js')) {
  const app = await startApplication();
  console.log('Expense claim worker ready');
  const stop = async () => { await app.stop(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { MeterController } from './controller.js';
import { fixedServices, MeterFlow } from './meter-flow.js';

export async function startApplication(serverAddress = '127.0.0.1:8801') {
  const flow = new MeterFlow(fixedServices);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  return { controller: new MeterController(client, flow), async close() { await worker.close(); await client.close(); cache.close(); } };
}

import { createHash } from 'node:crypto';
import { Client, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { VisaApplicationFlow, changes, data, holder, type Application } from './visa.js';

export async function createController(serverAddress = '127.0.0.1:8801') {
  const flow = new VisaApplicationFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  holder.flow = flow; holder.client = client;
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  return {
    async start(application: Application) {
      if (!application.applicationNumber?.trim() || !application.traveler?.trim() || !Array.isArray(application.documents) || application.documents.some(x => typeof x !== 'string')) throw new TypeError('Invalid application');
      const id = `visa-${application.applicationNumber}`;
      const requestId = createHash('sha256').update(JSON.stringify([application.applicationNumber, application.traveler, application.documents])).digest('hex');
      const runId = await client.startFlow(flow, id, application, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, timeoutMs: 14 * 24 * 60 * 60_000, attributes: [InitialAttribute.of(data, { application, status: 'submitting' })] });
      return { id, runId };
    },
    selectPickupSlot: (id: string, slot: string) => client.invokeRPC(flow.selectPickupSlot, id, slot),
    async read(id: string) { const [snapshot] = await client.getAttributes(id, data); return snapshot; },
    readCheckChange: (id: string, resumeToken = '', timeoutMs = 30000) => client.readStream(id, changes, resumeToken, timeoutMs),
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy } from '@superdurable/dex';
import { VisaFlow, application, status, check, caseNumber, pickupSlot, changes, timeoutOptions, type Application, type ClientHolder } from './visa-flow.js';

const flowId = (number: string) => `visa-${createHash("sha256").update(number).digest("hex")}`;
export async function createController(serverAddress = '127.0.0.1:8801') {
  const holder: ClientHolder = {};
  const flow = new VisaFlow(holder);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  holder.client = client; holder.flow = flow;
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return {
    async start(input: Application) {
      if (!input.applicationNumber.trim() || !input.traveler.trim() || !Array.isArray(input.documents) || !input.documents.every(d => typeof d === 'string')) throw new TypeError('Invalid application');
      const id = flowId(input.applicationNumber);
      const requestId = createHash('sha256').update(JSON.stringify([input.applicationNumber, input.traveler, input.documents])).digest('hex');
      await client.startFlow(flow, id, input, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, timeoutMs: 14 * 24 * 60 * 60_000, timeoutHandlerOptions: timeoutOptions });
      return id;
    },
    async choosePickup(number: string, slot: string) { await client.invokeRPC(flow.choosePickupSlot, flowId(number), slot); },
    async read(number: string) {
      const [app, state, securityCheck, consulateCase, slot] = await client.getAttributes(flowId(number), application, status, check, caseNumber, pickupSlot);
      return { application: app, status: state, check: securityCheck, caseNumber: consulateCase, pickupSlot: slot };
    },
    async readChange(number: string, resumeToken?: string) { return client.readStream(flowId(number), changes, resumeToken, 30_000); },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

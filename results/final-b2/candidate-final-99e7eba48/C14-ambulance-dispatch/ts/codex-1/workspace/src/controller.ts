import { createHash } from 'node:crypto';
import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { IncidentFlow, incidentState } from './incident.js';

async function main(): Promise<void> {
  const [incidentNumber, ...addressWords] = process.argv.slice(2);
  const address = addressWords.join(' ').trim();
  if (!incidentNumber?.trim() || !address) throw new Error('Usage: npm start -- INCIDENT_NUMBER ADDRESS');
  const flow = new IncidentFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 1 << 28 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? '127.0.0.1:8801';
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30000 });
    const flowId = `incident-${Buffer.from(incidentNumber).toString("base64url")}`;
    const runId = await client.startFlow(flow, flowId, { incidentNumber, address }, { requestId: createHash("sha256").update(JSON.stringify([incidentNumber, address])).digest("hex"), idReusePolicy: IdReusePolicy.DISALLOW, ignoreAlreadyStarted: true });
    console.log(JSON.stringify({ flowId, runId }));
    const result = await client.waitForFlow(flowId, 15 * 60_000);
    const [state] = await client.getAttributes(flowId, incidentState);
    console.log(JSON.stringify({ flowStatus: result.status, state }, null, 2));
  } finally {
    await worker.close();
    await client.close();
    cache.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

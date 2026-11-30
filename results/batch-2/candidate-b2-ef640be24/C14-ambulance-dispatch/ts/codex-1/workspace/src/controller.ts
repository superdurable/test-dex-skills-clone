import { createHash } from 'node:crypto';
import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { IncidentFlow, incident, location, provider, dispatched, status, type Incident } from './incident.js';

// The only dispatcher action in this process is starting an incident.
export async function startIncident(client: Client, flow: IncidentFlow, input: Incident) {
  if (!input.incidentNumber.trim() || !input.address.trim()) throw new TypeError('Incident number and address are required');
  const flowId = `incident-${createHash('sha256').update(input.incidentNumber).digest('hex')}`;
  await client.startFlow(flow, flowId, input, {requestId: `start:${input.incidentNumber}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW});
  return flowId;
}
export async function readIncident(client: Client, flowId: string) {
  const [details, located, foundBy, crews, currentStatus] = await client.getAttributes(flowId, incident, location, provider, dispatched, status);
  return { incident: details, location: located, provider: foundBy, dispatched: crews ?? [], status: currentStatus };
}
async function main() {
  const [number, ...addressParts] = process.argv.slice(2);
  if (!number || !addressParts.length) throw new Error('Usage: npm start -- INCIDENT_NUMBER ADDRESS');
  const address = process.env.DEX_SERVER_ADDRESS ?? 'localhost:8080';
  const flow = new IncidentFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({directory: process.env.DEX_BLOB_CACHE ?? './.dex-cache', maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress: address});
  const client = new Client(registry, cache, {serverAddress: address});
  try {
    await worker.start();
    await worker.waitPullRegistered({timeoutMs: 30000});
    const flowId = await startIncident(client, flow, {incidentNumber: number, address: addressParts.join(' ')});
    const result = await client.waitForFlow(flowId, 120000);
    console.log(JSON.stringify({flowId, result: result.status, state: await readIncident(client, flowId)}, null, 2));
  } finally { await worker.close(); await client.close(); cache.close(); }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch(error => { console.error(error); process.exitCode = 1; });

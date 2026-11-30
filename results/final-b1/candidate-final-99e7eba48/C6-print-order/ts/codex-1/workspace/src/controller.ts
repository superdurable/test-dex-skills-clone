import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client, FlowAlreadyStartedError, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { PrintOrderFlow, status, summary, type OrderInput } from './order.js';

const flow = new PrintOrderFlow();
const registry = new Registry([flow]);
const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const cache = openBlobCache({ directory: process.env.DEX_CACHE ?? '.dex-cache', maxBytes: 1 << 28 });
const client = new Client(registry, cache, { serverAddress: address });
const [command, id, file] = process.argv.slice(2);

function validate(value: unknown): asserts value is OrderInput {
  const photos = (value as OrderInput | null)?.photos;
  if (!Array.isArray(photos) || photos.length < 1 || photos.length > 200 || photos.some(p => !p || typeof p.photoId !== 'string' || !p.photoId || typeof p.printSize !== 'string' || !p.printSize || typeof p.paperType !== 'string' || !p.paperType)) throw new Error('Expected 1–200 photos, each with nonempty photoId, printSize and paperType');
}

async function main(): Promise<void> {
  if (command === 'worker') {
    const worker = new Worker(registry, cache, { serverAddress: address, pull: { maxConcurrentTasks: 201, reservedRpcTasks: 1 } });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
      console.log(`Worker ready at ${address}`);
      await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    } finally { await worker.close(); }
  } else if (command === 'start' && id && file) {
    const input: unknown = JSON.parse(await readFile(file, 'utf8'));
    validate(input);
    const requestId = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    try {
      const runId = await client.startFlow(flow, id, input, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      console.log(JSON.stringify({ orderId: id, runId }));
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new Error('Order ID already belongs to another request', { cause: error });
      throw error;
    }
  } else if (command === 'read' && id) {
    const [current, packing] = await client.getAttributes(id, status, summary);
    console.log(JSON.stringify({ orderId: id, status: current ?? 'rendering', ...(packing ? { packingSummary: packing } : {}) }, null, 2));
  } else throw new Error('Usage: controller worker | start ORDER_ID order.json | read ORDER_ID');
}
try { await main(); } finally { await client.close(); cache.close(); }

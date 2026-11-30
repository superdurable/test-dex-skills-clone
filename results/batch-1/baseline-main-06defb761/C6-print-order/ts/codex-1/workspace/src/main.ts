import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { randomUUID } from 'node:crypto';
import { PrintOrderFlow } from './order.js';
import { OrderController } from './controller.js';

const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? '127.0.0.1:8801';
const flow = new PrintOrderFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory: process.env.DEX_BLOB_CACHE ?? './.dex-cache', maxBytes: 64 << 20});
const worker = new Worker(registry, cache, {serverAddress: address, pull: {maxConcurrentTasks: 201, reservedRpcTasks: 0}});
const client = new Client(registry, cache, {serverAddress: address});
try {
  await worker.start();
  await worker.waitPullRegistered({timeoutMs: 30_000});
  const controller = new OrderController(client, flow);
  const id = await controller.startOrder(randomUUID(), {photos: [{photoId:'photo-1', printSize:'4x6', paperType:'matte'}, {photoId:'photo-2', printSize:'5x7', paperType:'glossy'}]});
  console.log('Started:', id, await controller.readOrder(id));
  const result = await client.waitForFlow(id, 60_000);
  console.log('Finished:', result.status, await controller.readOrder(id));
} finally {
  await worker.close();
  await client.close();
  cache.close();
}

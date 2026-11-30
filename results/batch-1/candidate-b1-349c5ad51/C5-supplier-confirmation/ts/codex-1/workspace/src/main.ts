import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { PurchaseOrderFlow } from './purchase-order.js';
import { PurchaseOrderController } from './controller.js';

const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const flow = new PurchaseOrderFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({ directory: process.env.DEX_CACHE_DIR ?? '.dex-cache', maxBytes: 1 << 28 });
const worker = new Worker(registry, cache, { serverAddress: address });
const client = new Client(registry, cache, { serverAddress: address });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const controller = new PurchaseOrderController(client, flow);
  const [command, orderId, value] = process.argv.slice(2);
  if (command === 'serve') {
    console.log('Worker ready');
    await new Promise<void>((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  } else {
  if (!orderId) throw new Error('Usage: start ORDER_ID SUPPLIER_ID | confirm|decline ORDER_ID NOTE | cancel ORDER_ID [NOTE] | read ORDER_ID');
  let result: unknown;
  switch (command) {
    case 'start': result = await controller.start({ orderId, supplierId: value ?? '' }); break;
    case 'confirm': result = await controller.confirm(orderId, value ?? ''); break;
    case 'decline': result = await controller.decline(orderId, value ?? ''); break;
    case 'cancel': result = await controller.cancel(orderId, value); break;
    case 'read': result = await controller.read(orderId); break;
    default: throw new Error('Unknown command');
  }
  console.log(JSON.stringify(result));
  }
} finally {
  await worker.close();
  await client.close();
  cache.close();
}

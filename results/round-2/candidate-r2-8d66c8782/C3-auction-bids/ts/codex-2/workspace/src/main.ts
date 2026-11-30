import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { AuctionFlow } from './auction.js';
import { AuctionController } from './controller.js';

export async function startApplication(address = '127.0.0.1:8801') {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (e) { await worker.close(); cache.close(); throw e; }
  const client = new Client(registry, cache, { serverAddress: address });
  const controller = new AuctionController(client, flow);
  return { controller, client, async stop() { await worker.close(); await client.close(); cache.close(); } };
}

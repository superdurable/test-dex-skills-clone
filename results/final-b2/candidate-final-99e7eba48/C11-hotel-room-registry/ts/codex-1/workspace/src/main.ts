import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { RoomFlow } from './room.js';
import { RoomController } from './controller.js';

export async function startApplication(serverAddress = '127.0.0.1:8801', projectToPostgres = true) {
  const flow = new RoomFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE ?? './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return { rooms: new RoomController(client, flow, projectToPostgres), client, worker,
    async close() { await worker.close(); await client.close(); cache.close(); } };
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const app = await startApplication(process.env.DEX_SERVER ?? '127.0.0.1:8801', process.env.ROOMS_POSTGRES !== '0');
  console.log('Room worker ready');
  const stop = async () => { await app.close(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

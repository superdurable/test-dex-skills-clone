import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { AdoptionFlow } from './adoption.js';
import { HomeVisitFlow, type Dependencies } from './visit.js';
import type { VisitResult } from './model.js';
import { ShelterController } from './controller.js';
export async function startShelter(serverAddress = '127.0.0.1:8801', visitService?: (visitNumber: string) => Promise<VisitResult>) {
  const deps: Dependencies = { visitService };
  const adoption = new AdoptionFlow(deps);
  const visit = new HomeVisitFlow(deps);
  Object.assign(deps, { adoption, visit });
  const registry = new Registry([adoption, visit]);
  const cache = openBlobCache({ directory: process.env.DEX_CACHE_DIR ?? './.dex-cache', maxBytes: 100_000_000 });
  const client = new Client(registry, cache, { serverAddress });
  deps.client = client;
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return { controller: new ShelterController(client, adoption, visit, deps), client, async close() { await worker.close(); await client.close(); cache.close(); } };
}
if (process.argv[1]?.endsWith('/main.js')) {
  const app = await startShelter(process.env.DEX_SERVER_ADDRESS);
  console.log('Shelter worker ready');
  const close = async () => { await app.close(); process.exit(0); };
  process.once('SIGINT', close); process.once('SIGTERM', close);
}

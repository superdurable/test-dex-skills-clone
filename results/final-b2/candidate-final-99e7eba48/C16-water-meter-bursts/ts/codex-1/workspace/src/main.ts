import { createServer } from 'node:http';
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { Controller } from './controller.js';
import { MeterReadingsFlow } from './meter-flow.js';

const flow = new MeterReadingsFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory: process.env.BLOB_DIR ?? './.blob-cache', maxBytes: 1 << 28});
const serverAddress = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const worker = new Worker(registry, cache, {serverAddress});
const client = new Client(registry, cache, {serverAddress});
await worker.start();
await worker.waitPullRegistered({timeoutMs:30_000});
const controller = new Controller(client, flow);
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let result: unknown;
    if (req.method === 'POST' && url.pathname === '/readings') {
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 16384) throw new TypeError('body too large'); }
      result = await controller.submit(JSON.parse(body));
      res.statusCode = 202;
    } else if (req.method === 'GET' && url.pathname === '/state') {
      const meterId = url.searchParams.get('meterId'); if (!meterId) throw new TypeError('meterId required');
      result = await controller.state(meterId);
    } else { res.statusCode = 404; result = {error:'not found'}; }
    res.setHeader('content-type','application/json'); res.end(JSON.stringify(result));
  } catch (error) {
    res.statusCode = error instanceof TypeError || error instanceof SyntaxError ? 400 : 503;
    res.setHeader('content-type','application/json'); res.end(JSON.stringify({error: error instanceof Error ? error.message : 'unknown error'}));
  }
});
server.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
async function stop() { await new Promise<void>(resolve => server.close(() => resolve())); await worker.close(); await client.close(); cache.close(); }
process.once('SIGINT', () => { stop().catch(console.error); });
process.once('SIGTERM', () => { stop().catch(console.error); });

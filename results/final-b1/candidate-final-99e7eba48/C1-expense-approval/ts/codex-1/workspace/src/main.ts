import { createServer } from 'node:http';
import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ExpenseClaimFlow } from './expense-claim.js';
import { Controller } from './controller.js';

const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const flow = new ExpenseClaimFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory:process.env.BLOB_CACHE_DIR ?? './.blob-cache',maxBytes:1 << 28});
const worker = new Worker(registry,cache,{serverAddress:address});
const client = new Client(registry,cache,{serverAddress:address});
try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30000}); }
catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
const controller = new Controller(client,flow);
const server = createServer(async (req,res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pieces = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    let result: unknown;
    if (req.method === 'POST' && pieces.length === 1 && pieces[0] === 'claims') {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      result = await controller.start(JSON.parse(Buffer.concat(chunks).toString()));
    } else if (req.method === 'GET' && pieces.length === 2 && pieces[0] === 'claims') result = (await controller.read(pieces[1])) ?? {status:'starting'};
    else if (req.method === 'POST' && pieces.length === 3 && pieces[0] === 'claims' && pieces[2] === 'decisions') {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      result = await controller.decide(pieces[1],body.actor,body.role,body.outcome,body.comment);
    } else { res.writeHead(404).end(); return; }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result));
  } catch (error) { res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:error instanceof Error ? error.message : String(error)})); }
});
server.listen(Number(process.env.PORT ?? 3000),'127.0.0.1',()=>console.log('Expense controller listening on localhost'));
async function shutdown() { server.close(); await worker.close(); await client.close(); cache.close(); }
process.once('SIGINT',()=>{shutdown().catch(console.error);}); process.once('SIGTERM',()=>{shutdown().catch(console.error);});

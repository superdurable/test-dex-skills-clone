import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy, RpcLockConflictError, FlowNotActiveOrNotFoundError, FlowClosingError, FlowAlreadyStartedError, FlowNotFoundError } from '@superdurable/dex';
import { ExpenseClaimFlow, claimState, type Claim, type DecisionInput } from './claim.js';

const flow = new ExpenseClaimFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory: process.env.BLOB_CACHE_DIR ?? '.blob-cache', maxBytes: 1 << 28});
const serverAddress = process.env.DEX_SERVER ?? '127.0.0.1:8801';
const worker = new Worker(registry, cache, {serverAddress});
await worker.start();
await worker.waitPullRegistered({timeoutMs:30000});
const client = new Client(registry, cache, {serverAddress});
const flowId = (n:string) => `expense-${createHash("sha256").update(n).digest("hex")}`;
const nonempty = (x:unknown): x is string => typeof x === 'string' && x.trim().length > 0;
function parseClaim(x: any): Claim {
  if (!x || !nonempty(x.claimNumber) || !nonempty(x.employee) || !nonempty(x.manager) || !nonempty(x.financeDirector) || !nonempty(x.description) || !Number.isSafeInteger(x.amountCents) || x.amountCents <= 0) throw new TypeError('Required: claimNumber, employee, manager, financeDirector, description, and positive integer amountCents');
  return {claimNumber:x.claimNumber, employee:x.employee, manager:x.manager, financeDirector:x.financeDirector, amountCents:x.amountCents, description:x.description};
}
function parseDecision(x:any): DecisionInput {
  if (!x || !nonempty(x.actor) || !['manager','finance_director'].includes(x.source) || typeof x.approved !== 'boolean' || (x.comment !== undefined && typeof x.comment !== 'string')) throw new TypeError('Required: actor, source, approved; comment is optional');
  return {actor:x.actor, source:x.source, approved:x.approved, ...(x.comment === undefined ? {} : {comment:x.comment})};
}
async function body(req: import('node:http').IncomingMessage): Promise<unknown> {
  let data = ''; for await (const chunk of req) { data += chunk; if (data.length > 65536) throw new TypeError('Request too large'); } return JSON.parse(data);
}
const http = createServer(async (req,res) => {
  const reply = (code:number, data:unknown) => {res.writeHead(code, {'content-type':'application/json'}); res.end(JSON.stringify(data));};
  try {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'POST' && path === '/claims') {
      const claim = parseClaim(await body(req));
      const requestId = createHash('sha256').update(JSON.stringify(claim)).digest('hex');
      const id = flowId(claim.claimNumber);
      const runId = await client.startFlow(flow,id,claim,{requestId, ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW});
      return reply(202,{flowId:id,runId});
    }
    const match = /^\/claims\/([^/]+)(\/decision)?$/.exec(path);
    if (!match) return reply(404,{error:'Not found'});
    const id = flowId(decodeURIComponent(match[1]));
    if (req.method === 'GET' && !match[2]) {
      const [snapshot] = await client.getAttributes(id,claimState);
      return reply(200,snapshot ?? {status:'initializing'});
    }
    if (req.method === 'POST' && match[2]) {
      const decision = parseDecision(await body(req));
      for (let attempt=0; attempt<20; attempt++) {
        try { const result = await client.invokeRPC(flow.decideClaim,id,decision); return reply(result.accepted ? 200 : 409,result); }
        catch (error) {
          if (error instanceof RpcLockConflictError) { await new Promise(r=>setTimeout(r,25)); continue; }
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return reply(409,{accepted:false,reason:'Claim is closed or unavailable'});
          throw error;
        }
      }
      return reply(503,{accepted:false,reason:'Decision was not accepted due to contention; retry'});
    }
    return reply(405,{error:'Method not allowed'});
  } catch (error) {
    if (error instanceof FlowAlreadyStartedError) return reply(409,{error:'Claim number already exists with a different request'});
    if (error instanceof FlowNotFoundError) return reply(404,{error:'Claim not found'});
    if (error instanceof TypeError || error instanceof SyntaxError) return reply(400,{error:error.message});
    console.error(error); return reply(500,{error:'Request failed; outcome may be unknown'});
  }
});
http.listen(Number(process.env.PORT ?? 3000),'127.0.0.1',()=>console.log('Controller listening at http://127.0.0.1:'+(process.env.PORT ?? 3000)));
async function shutdown() { http.close(); await worker.close(); await client.close(); cache.close(); }
process.on('SIGINT',()=>{void shutdown();}); process.on('SIGTERM',()=>{void shutdown();});

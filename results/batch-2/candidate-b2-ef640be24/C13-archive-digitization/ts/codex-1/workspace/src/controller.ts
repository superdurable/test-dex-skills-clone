import { createHash } from 'node:crypto';
import { Client, IdReusePolicy, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { DigitizationFlow, ocrProgress, colorProgress, requestAttribute, type Digitization } from './flow.js';

const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const flow = new DigitizationFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory:process.env.DEX_CACHE ?? './.dex-cache',maxBytes:1 << 28});
const client = new Client(registry,cache,{serverAddress:address});
const flowId = (customer: string, collection: string) => `digitization-${createHash('sha256').update(JSON.stringify([customer,collection])).digest('hex')}`;

async function main() {
 const [command, customer, collection, boxesArg] = process.argv.slice(2);
 if (command === 'worker') {
  const worker = new Worker(registry, cache, {serverAddress:address});
  await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000});
  console.log('Worker ready');
  await new Promise<void>(resolve => { process.once('SIGINT',resolve); process.once('SIGTERM',resolve); });
  await worker.close(); return;
 }
 if (!customer || !collection) throw new Error('Usage: controller start CUSTOMER COLLECTION BOXES | stop CUSTOMER COLLECTION | state CUSTOMER COLLECTION');
 const id = flowId(customer,collection);
 if (command === 'start') {
  const boxes = Number(boxesArg);
  if (!Number.isInteger(boxes) || boxes < 1 || boxes > 2000) throw new Error('BOXES must be an integer from 1 to 2000');
  const request: Digitization = {customerId:customer,collectionId:collection,boxes};
  const requestId = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const runId = await client.startFlow(flow,id,request,{requestId,idReusePolicy:IdReusePolicy.DISALLOW});
  console.log(JSON.stringify({flowId:id,runId}));
 } else if (command === 'stop') {
  for (let attempt=0;;attempt++) {
   try { await client.invokeRPC(flow.stopDigitization,id); break; }
   catch (error) { if (!(error instanceof RpcLockConflictError) || attempt >= 9) throw error; await new Promise(resolve => setTimeout(resolve,100)); }
  }
  console.log(JSON.stringify({flowId:id,stopRequested:true}));
 } else if (command === 'state') {
  const [request,ocr,color] = await client.getAttributes(id,requestAttribute,ocrProgress,colorProgress);
  const info = await client.describeFlow(id);
  console.log(JSON.stringify({flowId:id,status:info.status,request,ocr,color}));
 } else throw new Error('Unknown command');
}
try { await main(); } finally { await client.close(); cache.close(); }

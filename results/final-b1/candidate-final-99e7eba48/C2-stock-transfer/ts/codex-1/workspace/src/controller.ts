import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Registry, Worker, openBlobCache, InitialAttribute, IdReusePolicy } from '@superdurable/dex';
import { status, stage, TransferFlow } from './transfer.js';
import type { Transfer } from './warehouse.js';

const flow = new TransferFlow();
const registry = new Registry([flow]);
const cache = openBlobCache({directory: mkdtempSync(join(tmpdir(),'warehouse-dex-')), maxBytes: 1 << 28});
const serverAddress = process.env.DEX_SERVER ?? 'localhost:8080';
const client = new Client(registry,cache,{serverAddress});
const [command, id, ...args] = process.argv.slice(2);
try {
  if (command === 'worker') {
    const worker = new Worker(registry,cache,{serverAddress});
    try {
      await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000});
      console.log('Worker registered');
      await new Promise<void>((resolve) => { process.once('SIGINT',resolve); process.once('SIGTERM',resolve); });
    } finally { await worker.close(); }
  } else if (command === 'start' && id) {
    const [source,destination,product,quantityText,...note] = args;
    const quantity=Number(quantityText);
    if (!source || !destination || source===destination || !product || !Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('Use: start ID SOURCE DESTINATION PRODUCT POSITIVE_INTEGER [NOTE]; warehouses must differ');
    const input: Transfer = {source,destination,product,quantity,...(note.length ? {note:note.join(' ')} : {})};
    const requestId = createHash('sha256').update(JSON.stringify({id,input})).digest('hex');
    const runId = await client.startFlow(flow,id,input,{requestId,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW,attributes:[InitialAttribute.of(status,'in progress')]});
    console.log(JSON.stringify({id,runId}));
  } else if (command === 'status' && id) {
    const [value, lastStage] = await client.getAttributes(id,status,stage);
    console.log(JSON.stringify({id,status:value ?? 'in progress',stage:lastStage}));
  } else throw new Error('Use worker | start ID SOURCE DESTINATION PRODUCT QUANTITY [NOTE] | status ID');
} finally { await client.close(); cache.close(); }

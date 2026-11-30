import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { balance, report, RevisionRound, type RoundInput } from './revision.js';

// Usage: npm start -- [input.json] [flow-id]. This starts the round and reads its report.
const reading = process.argv[2] === 'read';
const input: RoundInput = !reading && process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : {
 initialBalance: 1000,
 adjustments: [{department:'Operations',amount:50},{department:'Sales',amount:-20}, {department:'IT',amount:10,failOpen:true}, {department:'HR',amount:5,obsolete:true}, {department:'Finance',amount:30,failSave:true}]
};
if (!Number.isFinite(input.initialBalance) || !Array.isArray(input.adjustments) || input.adjustments.length > 100 || input.adjustments.some(a => !a.department || !Number.isFinite(a.amount)) || new Set(input.adjustments.map(a => a.department)).size !== input.adjustments.length) throw new Error('Expected a finite initialBalance and at most 100 adjustments with unique department names and finite amounts');
const flow = new RevisionRound();
const registry = new Registry([flow]);
const cache = openBlobCache({directory:'.dex-cache',maxBytes: 1 << 28});
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? 'localhost:8080';
const worker = new Worker(registry, cache, {serverAddress});
const client = new Client(registry, cache, {serverAddress});
try {
 await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000});
 const id = process.argv[3] ?? (reading ? '' : `revision-${randomUUID()}`);
 if (!id) throw new Error('Provide a flow ID to read');
 if (reading) {
  const info = await client.describeFlow(id);
  const [currentBalance, currentReport] = await client.getAttributes(id,balance,report);
  console.log(JSON.stringify({flowId:id,status:info.status,balance:currentBalance,report:currentReport ?? null},null,2));
 } else {
 const runId = await client.startFlow(flow,id,input,{requestId:`start-${id}`,idReusePolicy:IdReusePolicy.DISALLOW});
 console.log(JSON.stringify({flowId:id,runId}));
 const result = await client.waitForFlow(id, 24 * 60 * 60_000);
 if (result.status !== 'completed') throw new Error(`Round ended ${result.status}`);
 const [finalBalance, finalReport] = await client.getAttributes(id,balance,report);
 console.log(JSON.stringify({flowId:id,status:result.status,balance:finalBalance,report:finalReport},null,2));
 }
} finally { await worker.close(); await client.close(); cache.close(); }

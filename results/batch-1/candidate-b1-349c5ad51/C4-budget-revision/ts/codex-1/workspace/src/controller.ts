import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client, FlowAlreadyStartedError, LongPollTimeoutError, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { BudgetRound, report, balance, type RoundInput } from './round.js';

function validate(value: unknown): RoundInput {
 const v = value as RoundInput;
 if (!v || !Number.isFinite(v.initialBalance) || !Array.isArray(v.adjustments) || v.adjustments.length > 100) throw new Error('Expected initialBalance and at most 100 adjustments');
 const names = new Set<string>();
 for (const a of v.adjustments) {
  if (!a || typeof a.department !== 'string' || !a.department.trim() || names.has(a.department) || !Number.isFinite(a.amount) || ['failOpen','obsolete','failSave'].some(k => (a as unknown as Record<string, unknown>)[k] !== undefined && typeof (a as unknown as Record<string, unknown>)[k] !== 'boolean')) throw new Error('Each adjustment needs a unique department, finite amount, and boolean flags');
  names.add(a.department);
 }
 return v;
}
async function main(): Promise<void> {
 const [command, id, file] = process.argv.slice(2);
 if (!id || !['run','read'].includes(command) || (command === 'run' && !file)) throw new Error('Usage: controller run FLOW_ID input.json | controller read FLOW_ID');
 const flow = new BudgetRound(); const registry = new Registry([flow]);
 const cache = openBlobCache({directory:'.blob-cache',maxBytes:1 << 28});
 const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
 const client = new Client(registry,cache,{serverAddress:address});
 const worker = new Worker(registry,cache,{serverAddress:address});
 try {
  if (command === 'run') {
   const input = validate(JSON.parse(await readFile(file!, 'utf8')));
   await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000});
   const requestId = createHash('sha256').update(JSON.stringify(input)).digest('hex');
   let runId: string;
   try { runId = await client.startFlow(flow,id,input,{requestId,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW}); }
   catch (error) { if (error instanceof FlowAlreadyStartedError) throw new Error(`Flow ID ${id} belongs to a different request`,{cause:error}); throw error; }
   console.log(JSON.stringify({flowId:id,runId,accepted:true}));
   for (;;) {
    try {
     const result = await client.waitForFlow(id, 120_000);
     if (result.status !== 'completed') throw new Error(`Round ended ${result.status}`);
     break;
    } catch (error) { if (!(error instanceof LongPollTimeoutError)) throw error; }
   }
  }
  const [currentBalance, roundReport] = await client.getAttributes(id,balance,report);
  const info = await client.describeFlow(id);
  console.log(JSON.stringify({flowId:id,status:info.status,balance:currentBalance,report:roundReport ?? null},null,2));
 } finally { await worker.close(); await client.close(); cache.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

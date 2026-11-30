import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { BudgetRevisionFlow, balance, report } from './budget.js';
import type { RoundInput } from './budget.js';

function validate(value: unknown): RoundInput {
  if (!value || typeof value !== 'object') throw new TypeError('Expected a round object');
  const input = value as RoundInput;
  if (!Number.isFinite(input.initialBalance) || !Array.isArray(input.adjustments)) throw new TypeError('Expected initialBalance and adjustments');
  const names = new Set<string>();
  for (const a of input.adjustments) {
    if (!a || typeof a.department !== 'string' || !a.department.trim() || names.has(a.department) || !Number.isFinite(a.amount)) throw new TypeError('Each adjustment needs a unique department and finite amount');
    for (const flag of [a.failOpen, a.obsolete, a.failSave]) if (flag !== undefined && typeof flag !== 'boolean') throw new TypeError('Flags must be boolean');
    names.add(a.department);
  }
  return input;
}

async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: npm start -- round.json [flow-id]');
  const input = validate(JSON.parse(await readFile(file, 'utf8')));
  const flowId = process.argv[3] ?? `budget-round-${randomUUID()}`;
  const flow = new BudgetRevisionFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: process.env.DEX_BLOB_DIR ?? './.dex-cache', maxBytes: 1 << 30 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? '127.0.0.1:8801';
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await client.startFlow(flow, flowId, input, { requestId: `start-${flowId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
    console.log(`Started or resumed ${flowId}`);
    // A start is the only user action in this process. Approval checks are services.
    const result = await client.waitForFlow(flowId, 24 * 60 * 60_000);
    if (result.status !== 'completed') throw new Error(`Round ended ${result.status}`);
    const [currentBalance, finalReport] = await client.getAttributes(flowId, balance, report);
    console.log(JSON.stringify({ flowId, balance: currentBalance, report: finalReport }, null, 2));
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

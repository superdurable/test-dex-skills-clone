import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy, FlowAlreadyStartedError } from '@superdurable/dex';
import { CatalogMigration, branchName, migrationNumber, readCount, status, writtenCount } from './migration.js';

const address = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const flow = new CatalogMigration();
const registry = new Registry([flow]);
const cache = openBlobCache({ directory: process.env.DEX_CACHE_DIR ?? `.dex-cache/${process.pid}`, maxBytes: 1 << 30 });
const client = new Client(registry, cache, { serverAddress: address });
const [command, number, branch] = process.argv.slice(2);
const flowId = (n: string) => `catalog-migration-${encodeURIComponent(n)}`;
async function main(): Promise<void> {
  if (command === 'worker') {
    const worker = new Worker(registry, cache, { serverAddress: address });
    try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
    catch (error) { await worker.close(); throw error; }
    console.log(`Worker ready at ${address}`);
    await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    await worker.close();
    return;
  }
  if (!number || !['start', 'status', 'wait'].includes(command ?? '')) throw new Error('Usage: worker | start <migration-number> <branch> | status <migration-number> | wait <migration-number>');
  const id = flowId(number);
  if (command === 'start') {
    if (!branch) throw new Error('Branch is required');
    const requestId = createHash('sha256').update(JSON.stringify([number, branch])).digest('hex');
    try {
      const runId = await client.startFlow(flow, id, { migrationNumber: number, branch }, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      console.log(JSON.stringify({ flowId: id, runId }));
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new Error(`Migration ${number} already exists with a different start request`, { cause: error });
      throw error;
    }
  } else if (command === 'status') {
    const [migration, libraryBranch, read, written, migrationStatus] = await client.getAttributes(id, migrationNumber, branchName, readCount, writtenCount, status);
    const info = await client.describeFlow(id);
    console.log(JSON.stringify({ flowId: id, runId: info.runId, engineStatus: info.status, migration, branch: libraryBranch, read: read ?? 0, written: written ?? 0, status: migrationStatus ?? 'starting' }));
  } else {
    const result = await client.waitForFlow(id, 120_000);
    if (result.status !== 'completed') throw new Error(`Migration ended ${result.status}`);
    const [read, written] = await client.getAttributes(id, readCount, writtenCount);
    console.log(JSON.stringify({ flowId: id, status: result.status, read, written }));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await client.close(); cache.close(); });

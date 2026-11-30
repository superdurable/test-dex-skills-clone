import { Client, IdReusePolicy, jsonCodec, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { MigrationFlow, readCount, writtenCount, type MigrationInput } from './migration.js';
import { fixedServices } from './services.js';

// The only user actions are starting a migration and reading its progress.
async function main() {
  const [command, migrationNumber, branch] = process.argv.slice(2);
  if (!['worker', 'start', 'state', 'wait'].includes(command ?? '') || (command !== 'worker' && !migrationNumber) || (command === 'start' && !branch)) throw new Error('Usage: worker | start <migration-number> <branch> | state <migration-number> | wait <migration-number>');
  const flow = new MigrationFlow(fixedServices);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_CACHE_DIR ?? '.dex-cache', maxBytes: 1 << 30 });
  const address = process.env.DEX_SERVER_ADDRESS ?? 'localhost:8080';
  const worker = new Worker(registry, cache, { serverAddress: address });
  const client = new Client(registry, cache, { serverAddress: address });
  const flowId = `library-migration-${Buffer.from(migrationNumber ?? '').toString('base64url')}`;
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    if (command === 'worker') {
      console.log('Worker ready');
      await new Promise<void>((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    } else if (command === 'worker') {
      console.log('Worker ready');
      await new Promise<void>((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    } else if (command === 'start') {
      const input: MigrationInput = { migrationNumber, branch: branch! };
      const runId = await client.startFlow(flow, flowId, input, { requestId: `start:${JSON.stringify(input)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      console.log(JSON.stringify({ flowId, runId }));
    } else if (command === 'state') {
      const [read, written] = await client.getAttributes(flowId, readCount, writtenCount);
      const info = await client.describeFlow(flowId);
      console.log(JSON.stringify({ flowId, status: info.status, read: read ?? 0, written: written ?? 0 }));
    } else {
      const result = await client.waitForFlow(flowId, 60_000);
      console.log(JSON.stringify({ flowId, status: result.status, ...(result.status === 'completed' ? { totals: result.singleOutput(jsonCodec<{ read: number; written: number }>()) } : { result }) }));
    }
  } finally { await worker.close(); await client.close(); cache.close(); }
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });

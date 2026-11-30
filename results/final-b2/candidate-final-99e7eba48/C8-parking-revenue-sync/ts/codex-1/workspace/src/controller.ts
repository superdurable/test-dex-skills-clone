import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { ParkingAgreement, agreementState } from './agreement.js';

const flow = new ParkingAgreement();
const registry = new Registry([flow]);
const cache = openBlobCache({ directory: process.env.DEX_BLOB_DIR ?? '.dex-blobs', maxBytes: 1 << 28 });
const serverAddress = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
const worker = new Worker(registry, cache, { serverAddress });
const client = new Client(registry, cache, { serverAddress });
const [command, id, value, extra] = process.argv.slice(2);
try {
  if (command === 'serve') {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Worker ready on ${serverAddress}`);
    await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  } else if (!id) {
    throw new Error('Usage: start ID COUNT | now ID | skip-next ID | retry ID NUMBER | skip-failed ID NUMBER | state ID | serve');
  } else if (command === 'start') {
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('COUNT must be an integer from 1 to 10000');
    const runId = await client.startFlow(flow, id, { exportCount: count }, { requestId: `start:${id}:${count}`, idReusePolicy: IdReusePolicy.DISALLOW, ignoreAlreadyStarted: true });
    console.log(JSON.stringify({ flowId: id, runId }));
  } else if (command === 'now' || command === 'skip-next') {
    await client.invokeRPC(flow.requestNextExport, id, command === 'now' ? 'now' : 'skip');
    console.log('Request accepted');
  } else if (command === 'retry' || command === 'skip-failed') {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('NUMBER must be a positive integer');
    await client.invokeRPC(flow.decideFailedExport, id, { number, action: command === 'retry' ? 'retry' : 'skip' });
    console.log('Decision accepted');
  } else if (command === 'state') {
    const [agreement] = await client.getAttributes(id, agreementState);
    const info = await client.describeFlow(id);
    console.log(JSON.stringify({ status: info.status, agreement }, null, 2));
  } else {
    throw new Error(`Unknown command: ${command} ${extra ?? ''}`);
  }
} finally {
  if (command === 'serve') await worker.close(); await client.close(); cache.close();
}

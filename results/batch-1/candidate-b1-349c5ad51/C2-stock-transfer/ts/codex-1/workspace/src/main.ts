import { Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { TransferFlow } from './transfer.js';
import { Warehouse } from './warehouse.js';
import { TransferController } from './controller.js';

const address = process.env.DEX_SERVER ?? '127.0.0.1:8801';
const flow = new TransferFlow(new Warehouse());
const registry = new Registry([flow]);
const cache = openBlobCache({directory: process.env.DEX_CACHE ?? '.dex/cache',maxBytes: 100_000_000});
const worker = new Worker(registry,cache,{serverAddress:address});
const client = new Client(registry,cache,{serverAddress:address});
try {
  await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000});
  const controller = new TransferController(client,flow);
  const [command,id,body] = process.argv.slice(2);
  if(command === 'start' && id && body) {
    await controller.startTransfer(id,JSON.parse(body));
    await client.waitForFlow(id,60_000);
    console.log(JSON.stringify(await controller.readTransfer(id)));
  } else if(command === 'read' && id) console.log(JSON.stringify(await controller.readTransfer(id) ?? null));
  else if(command === 'worker') {
    console.log(`Worker ready at ${address}`);
    await new Promise<void>(resolve => {process.once('SIGINT',resolve);process.once('SIGTERM',resolve);});
  } else console.log('Usage: start ID JSON | read ID | worker');
} finally { await worker.close(); await client.close(); cache.close(); }

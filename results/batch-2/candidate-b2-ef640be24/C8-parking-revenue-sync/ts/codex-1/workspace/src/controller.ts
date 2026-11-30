import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { parkingFlow, state } from './parking.js';

/** A minimal in-process controller. Keep one instance alive with the worker. */
export async function createController(serverAddress: string, cacheDirectory: string) {
  const registry = new Registry([parkingFlow]);
  const cache = openBlobCache({directory:cacheDirectory, maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, {serverAddress});
  return {
    async start(id: string, exports: number) {
      await client.startFlow(parkingFlow, id, {exports}, {requestId:`start:${id}`, ignoreAlreadyStarted:true, idReusePolicy:IdReusePolicy.DISALLOW});
      return id;
    },
    async exportNow(id: string) { await client.invokeRPC(parkingFlow.requestSchedule,id,'now'); },
    async skipNext(id: string) { await client.invokeRPC(parkingFlow.requestSchedule,id,'skip'); },
    async retryExport(id: string, number: number) { await client.invokeRPC(parkingFlow.decideExport,id,{number,action:'retry'}); },
    async skipFailedExport(id: string, number: number) { await client.invokeRPC(parkingFlow.decideExport,id,{number,action:'skip'}); },
    async read(id: string) { const [value] = await client.getAttributes(id,state); return value; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

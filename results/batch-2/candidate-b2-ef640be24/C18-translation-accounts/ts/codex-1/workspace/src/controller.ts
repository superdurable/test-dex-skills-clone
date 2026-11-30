import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { createHash } from 'node:crypto';
import { TranslationFlow, translationStatus, type Translation } from './translation.js';

export async function createController(serverAddress: string, cacheDirectory: string) {
  const flow = new TranslationFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  return {
    async startTranslation(input: Translation) {
      const requestId = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      await client.startFlow(flow, input.translationNumber, input, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return input.translationNumber;
    },
    retryTranslation: (number: string) => client.invokeRPC(flow.retryTranslation, number),
    stopTranslation: (number: string) => client.stopFlow(number),
    async getTranslation(number: string) { const [status] = await client.getAttributes(number, translationStatus); return { info: await client.describeFlow(number), status }; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

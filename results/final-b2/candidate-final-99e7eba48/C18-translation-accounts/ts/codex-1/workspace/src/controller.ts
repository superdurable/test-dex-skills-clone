import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { TranslationFlow, type TranslationInput } from './translation.js';

// Partial controller: the account and durable submission workflows are not implemented.
export async function openController(serverAddress: string, cacheDirectory: string) {
  const flow = new TranslationFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return {
    startTranslation: (translationNumber: string, input: TranslationInput) => client.startFlow(flow, translationNumber, input, { requestId: `translation:${translationNumber}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }),
    retryTranslation: (translationNumber: string) => client.invokeRPC(flow.retryTranslation, translationNumber, undefined),
    stopTranslation: (translationNumber: string) => client.stopFlow(translationNumber),
    readTranslation: (translationNumber: string) => client.getAttributes(translationNumber, flow.status, flow.result),
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

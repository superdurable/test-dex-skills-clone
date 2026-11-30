import { BlobCache, Client, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { DigitizationFlow } from './digitization.js';
export function createRuntime(): {flow: DigitizationFlow; client: Client; worker: Worker; cache: BlobCache} {
 const flow = new DigitizationFlow();
 const registry = new Registry([flow]);
 const cache = openBlobCache({directory: process.env.DEX_CACHE_DIR ?? '.dex-cache', maxBytes: 1 << 28});
 const serverAddress = process.env.DEX_ADDRESS ?? '127.0.0.1:8801';
 return {flow, cache, client: new Client(registry, cache, {serverAddress}), worker: new Worker(registry, cache, {serverAddress})};
}

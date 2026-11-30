import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { AuctionFlow, chunks, state, type BidInput } from './auction.js';

export async function createController(serverAddress = 'localhost:50051') {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const client = new Client(registry, cache, { serverAddress });
  async function retry<T>(fn: () => Promise<T>): Promise<T> {
    for (;;) { try { return await fn(); } catch (error) { if (!(error instanceof RpcLockConflictError)) throw error; await new Promise(resolve => setTimeout(resolve, 10)); } }
  }
  return {
    start: (id: string) => client.startFlow(flow, id, undefined, { requestId: `start:${id}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }),
    async bid(id: string, bid: BidInput) { try { return await retry(() => client.invokeRPC(flow.placeBid, id, bid)); } catch (error) { if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) return { accepted: false, reason: 'Auction is closed or unavailable' }; throw error; } },
    close: (id: string, note: string) => retry(() => client.invokeRPC(flow.endAuction, id, { note })),
    async status(id: string) { const [s] = await client.getAttributes(id, state); return s ?? { phase: 'open', next: 1 }; },
    async bids(id: string, pageToken?: string) {
      if (pageToken !== undefined && !/^[1-9]\d*$/.test(pageToken)) throw new Error('Invalid page token');
      for (;;) {
        const [s] = await client.getAttributes(id, state);
        const next = s?.next ?? 1;
        const end = pageToken === undefined ? next : Number(pageToken);
        const oldest = Math.max(1, next - 2000);
        if (!Number.isSafeInteger(end) || end > next || (pageToken !== undefined && end <= oldest)) throw new Error('Page expired or invalid');
        const start = Math.max(oldest, end - 50);
        if (start === end) return { bids: [], nextPageToken: undefined };
        const currentFirst = Math.floor((next - 1) / 50) * 50 + 1;
        const firstChunk = Math.floor((start - 1) / 50) * 50 + 1;
        const lastChunk = Math.floor((end - 2) / 50) * 50 + 1;
        const key = (n: number) => n === currentFirst ? 'current' : String(n).padStart(20, '0');
        const [first, last] = await client.getAttributes(id, chunks.instance(key(firstChunk)), chunks.instance(key(lastChunk)));
        if (!first || !last) continue;
        const combined = firstChunk === lastChunk ? first : [...first, ...last];
        const bids = combined.filter(b => b.sequence >= start && b.sequence < end).reverse();
        if (bids.length !== end - start) continue;
        return { bids, nextPageToken: start > oldest ? String(start) : undefined };
      }
    },
    async stop() { await worker.close(); await client.close(); cache.close(); },
  };
}

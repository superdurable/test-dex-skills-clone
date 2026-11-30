import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, openBlobCache, Registry, RpcLockConflictError, Worker } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';
import { AuctionFlow, auctionState, INACTIVITY_MS, type BidInput, type BidResult } from './auction.js';

export async function createController(address = '127.0.0.1:8801', cacheDirectory = './.dex-cache') {
  const flow = new AuctionFlow(); const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); } catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress: address });
  async function retryContention<T>(fn: () => Promise<T>): Promise<T> {
    let n = 0;
    for (;;) { try { return await fn(); } catch (error) { if (!(error instanceof RpcLockConflictError)) throw error; await delay(Math.min(100, 2 ** Math.min(n++, 6)) + Math.random() * 10); } }
  }
  return {
    async start(auctionId: string) { return client.startFlow(flow, auctionId, undefined, { requestId: `start:${auctionId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }); },
    async bid(auctionId: string, requestId: string, bid: BidInput): Promise<BidResult> {
      if (typeof bid?.bidder !== 'string' || !bid.bidder.trim()) return { accepted: false, reason: 'A bidder is required.' };
      if (typeof bid.amount !== 'number' || !Number.isFinite(bid.amount) || bid.amount <= 0) return { accepted: false, reason: 'The amount must be a positive US dollar amount.' };
      try { return await retryContention(() => client.invokeRPCWithOptions(flow.placeBid, auctionId, bid, { requestId })); }
      catch (error) { if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) { const [state] = await client.getAttributes(auctionId, auctionState); if (state?.end) return { accepted: false, reason: 'The auction has ended.' }; } throw error; }
    },
    async end(auctionId: string, requestId: string, note: string) {
      if (typeof note !== 'string') throw new TypeError('A closing note must be a string.');
      try { return await retryContention(() => client.invokeRPCWithOptions(flow.endAuction, auctionId, { note }, { requestId })); }
      catch (error) { if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) { const [state] = await client.getAttributes(auctionId, auctionState); if (state?.end) return { ended: false, end: state.end }; } throw error; }
    },
    async read(auctionId: string, before?: number) {
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new TypeError('Invalid page cursor');
      const [state] = await client.getAttributes(auctionId, auctionState);
      if (!state) { const info = await client.describeFlow(auctionId); return { status: 'open' as const, deadline: new Date(info.startedAt.getTime() + INACTIVITY_MS).toISOString(), bids: [], nextBefore: undefined }; }
      const bids = state.bids.filter(b => before === undefined || b.sequence < before).slice(-50).reverse();
      const nextBefore = bids.length && state.bids.some(b => b.sequence < bids[bids.length - 1].sequence) ? bids[bids.length - 1].sequence : undefined;
      return { status: state.end ? 'ended' as const : 'open' as const, end: state.end, deadline: new Date(state.deadline).toISOString(), bids, nextBefore };
    },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}

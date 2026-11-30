import { createHash } from "node:crypto";

import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, InitialAttribute, openBlobCache, Registry, RpcLockConflictError, Worker } from '@superdurable/dex';
import { AuctionFlow, auctionState, BidInput, INACTIVITY_MS } from './auction.js';

export async function createController(serverAddress: string, cacheDirectory: string) {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  async function retryLock<T>(call: () => Promise<T>): Promise<T> {
    for (;;) {
      try { return await call(); }
      catch (error) {
        if (!(error instanceof RpcLockConflictError)) throw error;
        await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 40));
      }
    }
  }
  return {
    async start(lotId: string) {
      const flowId = `auction-${createHash("sha256").update(lotId).digest("hex")}`;
      const runId = await client.startFlow(flow, flowId, undefined, { requestId: `start:${lotId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(auctionState, { status: 'open', deadline: Date.now() + INACTIVITY_MS, nextSequence: 1, bids: [] })] });
      return { flowId, runId };
    },
    async bid(flowId: string, requestId: string, input: BidInput) {
      if (typeof input?.bidder !== 'string' || !input.bidder.trim()) return { accepted: false as const, reason: 'Bidder is required' };
      if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) return { accepted: false as const, reason: 'Amount must be a positive finite number of US dollars' };
      try { return await retryLock(() => client.invokeRPCWithOptions(flow.placeBid, flowId, input, { requestId })); }
      catch (error) { if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return { accepted: false as const, reason: 'Auction has ended or was not found' }; throw error; }
    },
    async end(flowId: string, requestId: string, note: string) {
      try { return await retryLock(() => client.invokeRPCWithOptions(flow.endAuction, flowId, { note }, { requestId })); }
      catch (error) { if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return { ended: false }; throw error; }
    },
    async read(flowId: string, beforeSequence?: number) {
      const [state] = await client.getAttributes(flowId, auctionState);
      if (!state) throw new Error('Auction state not found');
      const bids = state.bids.filter(b => beforeSequence === undefined || b.sequence < beforeSequence).slice(-50).reverse();
      return { status: state.status, end: state.end, bids, nextBeforeSequence: bids.length === 50 ? bids[bids.length - 1].sequence : undefined };
    },
    async stop() { await worker.close(); await client.close(); cache.close(); },
  };
}

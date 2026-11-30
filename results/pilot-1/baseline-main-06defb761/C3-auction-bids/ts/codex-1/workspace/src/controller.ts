import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';
import { AuctionFlow, auctionState, INACTIVITY_MS, validateBid, type BidInput, type BidResult, type Page } from './auction.js';

export async function createAuctionController(serverAddress: string, cacheDirectory: string) {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });

  // Lock conflicts are admission contention, not a business rejection. Keep retrying
  // with jitter until Dex accepts the request or returns another, actionable error.
  async function retryContention<T>(operation: () => Promise<T>): Promise<T> {
    let retries = 0;
    for (;;) {
      try { return await operation(); }
      catch (error) {
        if (!(error instanceof RpcLockConflictError)) throw error;
        const cap = Math.min(250, 5 * 2 ** Math.min(retries++, 6));
        await delay(Math.floor(Math.random() * cap) + 1);
      }
    }
  }
  return {
    // Reuse the exact openedAt and requestId when retrying the same start.
    async startAuction(auctionId: string, requestId: string, openedAt: number): Promise<void> {
      if (!auctionId || !requestId || !Number.isFinite(openedAt)) throw new TypeError('auctionId, requestId and openedAt are required');
      await client.startFlow(flow, auctionId, undefined, {
        requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(auctionState, { bids: [], nextSequence: 1, deadline: openedAt + INACTIVITY_MS, ending: null })],
        configOverride: { stepDurability: 'sync', historyWindowEvents: 4000 },
      });
    },
    // requestId must identify this bid, and be reused only for the same payload.
    async placeBid(auctionId: string, requestId: string, bid: BidInput): Promise<BidResult> {
      const reason = validateBid(bid);
      if (reason) return { accepted: false, reason };
      if (!requestId) throw new TypeError('requestId is required');
      try { return await retryContention(() => client.invokeRPCWithOptions(flow.placeBid, auctionId, bid, { requestId })); }
      catch (error) {
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          const [current] = await client.getAttributes(auctionId, auctionState);
          if (current?.ending) return { accepted: false, reason: 'Auction has ended' };
        }
        throw error;
      }
    },
    async endAuction(auctionId: string, requestId: string, note: string): Promise<{ ended: boolean }> {
      if (!requestId || typeof note !== 'string') throw new TypeError('requestId and closing note are required');
      try { return await retryContention(() => client.invokeRPCWithOptions(flow.endAuction, auctionId, { note }, { requestId })); }
      catch (error) {
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          const [current] = await client.getAttributes(auctionId, auctionState);
          if (current?.ending) return { ended: false };
        }
        throw error;
      }
    },
    async readAuction(auctionId: string, before?: number): Promise<Page> {
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new TypeError('Invalid page cursor');
      const [current] = await client.getAttributes(auctionId, auctionState);
      if (!current) throw new Error('Auction state is missing');
      const eligible = current.bids.filter(b => before === undefined || b.sequence < before).reverse();
      const bids = eligible.slice(0, 50);
      const ending = current.ending ?? (Date.now() >= current.deadline ? { kind: 'inactivity' as const, note: 'unsold' as const } : null);
      return { bids, nextBefore: eligible.length > 50 ? bids[bids.length - 1].sequence : null, ending, open: ending === null };
    },
    async close(): Promise<void> { await worker.close(); await client.close(); cache.close(); },
  };
}

import { Client, Registry, Worker, openBlobCache, IdReusePolicy, RpcLockConflictError, FlowNotActiveOrNotFoundError, FlowClosingError, type RPCInvokeOptions } from '@superdurable/dex';
import { AuctionFlow, type BidInput, type PageInput } from './auction.js';

export async function startApplication(serverAddress = process.env.DEX_SERVER_ADDRESS ?? 'localhost:8801', cacheDirectory = '.dex-cache') {
  const auction = new AuctionFlow();
  const registry = new Registry([auction]);
  const cache = openBlobCache({directory:cacheDirectory, maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  const client = new Client(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  async function retry<T>(fn: () => Promise<T>): Promise<T> {
    for (;;) {
      try { return await fn(); }
      catch (e) { if (!(e instanceof RpcLockConflictError)) throw e; await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 40)); }
    }
  }
  const options = (requestId: string): RPCInvokeOptions => ({requestId});
  return {
    start: (id: string, requestId: string) => client.startFlow(auction, id, undefined, {requestId, idReusePolicy:IdReusePolicy.DISALLOW, ignoreAlreadyStarted:true}),
    bid: async (id: string, bid: BidInput, requestId: string) => {
      if (typeof bid?.bidder !== 'string' || !bid.bidder.trim()) return {accepted:false, reason:'A bidder is required.'};
      if (typeof bid.amount !== 'number' || !Number.isFinite(bid.amount) || bid.amount <= 0) return {accepted:false, reason:'The amount must be a positive US dollar amount.'};
      try { return await retry(() => client.invokeRPCWithOptions(auction.placeBid, id, bid, options(requestId))); }
      catch (e) { if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) { const info = await client.describeFlow(id); if (info.status !== 'running') return {accepted:false, reason:'The auction has ended.'}; } throw e; }
    },
    close: (id: string, note: string, requestId: string) => retry(() => client.invokeRPCWithOptions(auction.closeAuction, id, {note}, options(requestId))),
    read: (id: string, input: PageInput = {}) => client.invokeRPC(auction.getBidPage, id, input),
    stop: async () => { await worker.close(); await client.close(); cache.close(); },
  };
}

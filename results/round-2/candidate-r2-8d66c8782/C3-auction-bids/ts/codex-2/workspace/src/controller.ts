import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy } from '@superdurable/dex';
import { AuctionFlow, Bid, chunks, chunkKey } from './auction.js';

export class AuctionController {
  constructor(private readonly client: Client, private readonly flow: AuctionFlow) {}
  start(auctionId: string) {
    return this.client.startFlow(this.flow, auctionId, undefined, { requestId: `start:${auctionId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
  }
  async bid(auctionId: string, bid: Bid, requestId: string) {
    try { return await this.client.invokeRPCWithOptions(this.flow.placeBid, auctionId, bid, { requestId }); }
    catch (e) { if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) return { accepted: false, reason: 'Auction has ended or does not exist.' }; throw e; }
  }
  async close(auctionId: string, note: string, requestId: string) {
    try { return await this.client.invokeRPCWithOptions(this.flow.endAuction, auctionId, { note }, { requestId }); }
    catch (e) { if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) return { accepted: false }; throw e; }
  }
  status(auctionId: string) { return this.client.invokeRPC(this.flow.getAuction, auctionId); }
  async bids(auctionId: string, before?: number) {
    const end = before ?? (await this.status(auctionId)).total;
    const first = Math.max(0, end - 50);
    const ids = new Set<number>();
    for (let seq = first; seq < end; seq++) ids.add(Math.floor(seq / 50));
    return this.client.invokeRPCWithOptions(this.flow.getBids, auctionId, { before: end }, { loadAttributeMapInstances: [...ids].map(n => chunks.load(chunkKey(n))) });
  }
}

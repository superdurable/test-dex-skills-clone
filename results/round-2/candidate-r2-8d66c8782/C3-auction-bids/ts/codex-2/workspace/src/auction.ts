import { Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, declareRPCMethod, forceCompleteIfChannelsEmpty, goTo, jsonCodec, voidCodec } from '@superdurable/dex';

export type Bid = { bidder: string; amount: number };
type RecordedBid = Bid & { sequence: number };
type End = { kind: 'seller'; note: string } | { kind: 'inactivity' };
type State = { status: 'open' | 'ended'; total: number; end?: End };
type LoopInput = { closing?: End };
const state = new Attribute<State>('auction-state', jsonCodec<State>());
export const chunks = new AttributeMap<RecordedBid[]>('bid-chunks', jsonCodec<RecordedBid[]>());
const bids = new Channel<Bid>('bids', jsonCodec<Bid>());
const closeRequests = new Channel<{ note: string }>('close-requests', jsonCodec<{ note: string }>());
const CHUNK = 50, RETAIN = 2000, INACTIVITY = 30 * 24 * 60 * 60 * 1000;
export const chunkKey = (n: number) => String(n).padStart(16, '0');

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Open the lot and begin waiting for bids or closure."
class OpenAuction implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'OpenAuction'; }
  execute(ctx: Context): StepDecision {
    state.set(ctx, { status: 'open', total: 0 });
    return goTo(AwaitAuction, {});
  }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record accepted bids and race seller closure against inactivity."
class AwaitAuction implements Step<LoopInput> {
  getStepType() { return 'AwaitAuction'; }
  getStepOptions(): StepOptions { return { executeLoadAttributeMaps: [chunks], executeDurability: 'sync' }; }
  waitFor(_ctx: Context, input: LoopInput): Wait {
    return input.closing ? Wait.until(bids.range(1, CHUNK)) : Wait.anyOf(bids.range(1, CHUNK), closeRequests.forOne(), Timer.byDuration(INACTIVITY, 'inactivity'));
  }
  execute(ctx: Context, input: LoopInput): StepDecision {
    const received = bids.results(ctx);
    const current = state.get(ctx);
    let total = current.total;
    for (const bid of received) {
      const seq = total++;
      const chunkId = chunkKey(Math.floor(seq / CHUNK));
      const chunk = chunks.get(ctx, chunkId) ?? [];
      chunks.set(ctx, chunkId, [...chunk, { ...bid, sequence: seq }]);
      if (total > RETAIN && (total - RETAIN) % CHUNK === 0) chunks.delete(ctx, chunkKey((total - RETAIN) / CHUNK - 1));
    }
    state.set(ctx, { ...current, total });
    if (input.closing?.kind === 'inactivity' && received.length) { state.set(ctx, { status: 'open', total }); return goTo(AwaitAuction, {}); }
    if (input.closing?.kind === 'inactivity' && received.length) { state.set(ctx, { status: 'open', total }); return goTo(AwaitAuction, {}); }
    if (input.closing) return goTo(FinishAuction, input.closing);
    if (received.length) return goTo(AwaitAuction, {});
    const [close] = closeRequests.results(ctx);
    if (close) return goTo(FinishAuction, { kind: 'seller', note: close.note });
    if (ctx.hasTimerFired()) return goTo(FinishAuction, { kind: 'inactivity' });
    return goTo(AwaitAuction, {});
  }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"End only after every accepted bid has been drained."
class FinishAuction implements Step<End> {
  getStepType() { return 'FinishAuction'; }
  getStepOptions(): StepOptions { return { executeDurability: 'sync' }; }
  execute(ctx: Context, end: End): StepDecision {
    const current = state.get(ctx);
    state.set(ctx, { ...current, status: 'ended', end });
    return forceCompleteIfChannelsEmpty(end, StepMovement.of(AwaitAuction, { closing: end }), bids);
  }
}

export class AuctionFlow implements Flow<void> {
  private readonly open = new OpenAuction();
  private readonly awaiting = new AwaitAuction();
  private readonly finish = new FinishAuction();
  getFlowType() { return 'AuctionFlow'; }
  getSteps(): StepList<void> { return StepList.startStep(this.open).otherSteps(this.awaiting, this.finish); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state, chunks], channels: [bids, closeRequests] }; }
  placeBid(ctx: Context, bid: Bid): RPCResult<{ accepted: boolean; reason?: string }> {
    if (!bid || typeof bid.bidder !== 'string' || !bid.bidder.trim()) return { output: { accepted: false, reason: 'A bidder is required.' } };
    if (typeof bid.amount !== 'number' || !Number.isFinite(bid.amount) || bid.amount <= 0) return { output: { accepted: false, reason: 'Amount must be a positive US dollar amount.' } };
    bids.publish(ctx, { bidder: bid.bidder, amount: bid.amount });
    return { output: { accepted: true } };
  }
  endAuction(ctx: Context, input: { note: string }): RPCResult<{ accepted: boolean }> {
    if (!input || typeof input.note !== 'string') throw new TypeError('A closing note is required');
    closeRequests.publish(ctx, input);
    return { output: { accepted: true } };
  }
  getAuction(ctx: Context): RPCResult<State> { return { output: state.get(ctx) ?? { status: 'open', total: 0 } }; }
  getBids(ctx: Context, input: { before?: number }): RPCResult<{ bids: RecordedBid[]; nextBefore?: number }> {
    const total = state.get(ctx)?.total ?? 0;
    const oldest = Math.max(0, total - RETAIN);
    const before = input?.before ?? total;
    if (!Number.isSafeInteger(before) || before < oldest || before > total) throw new RangeError('Invalid or expired page cursor');
    const lower = Math.max(oldest, before - CHUNK);
    const result: RecordedBid[] = [];
    for (let seq = before - 1; seq >= lower; seq--) {
      const chunk = chunks.get(ctx, chunkKey(Math.floor(seq / CHUNK)));
      const bid = chunk?.find(b => b.sequence === seq);
      if (!bid) throw new Error('Retained bid is missing');
      result.push(bid);
    }
    return { output: { bids: result, ...(lower > oldest ? { nextBefore: lower } : {}) } };
  }
}
declareRPCMethod(AuctionFlow, 'placeBid', {});
declareRPCMethod(AuctionFlow, 'endAuction', {});
declareRPCMethod(AuctionFlow, 'getAuction', {});
declareRPCMethod(AuctionFlow, 'getBids', {});

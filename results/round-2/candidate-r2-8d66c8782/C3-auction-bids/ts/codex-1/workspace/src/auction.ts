import { Attribute, AttributeMap, Channel, StepList, Timer, Wait, goTo, gracefulComplete, jsonCodec, rpc, voidCodec, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface BidInput { bidder: string; amount: number }
export interface Bid extends BidInput { sequence: number }
export interface AuctionState { status: 'open' | 'closing' | 'ended'; reason?: 'seller' | 'inactivity'; note?: string; nextSequence: number }
export interface BidResult { accepted: boolean; reason?: string }
export interface PageInput { before?: number }
export interface Page { bids: Bid[]; nextBefore?: number; state: AuctionState }
const state = new Attribute('auction-state', jsonCodec<AuctionState>());
const chunks = new AttributeMap('bid-chunks', jsonCodec<Bid[]>());
type Event = {kind:'bid'; bid:BidInput} | {kind:'close'};
const bids = new Channel('accepted-bids', jsonCodec<Event>());
const initial = (): AuctionState => ({status:'open', nextSequence: 1});
const key = (sequence: number): string => String(Math.floor((sequence - 1) / 50) % 40);
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record accepted bids and end the lot when it closes or becomes inactive."
class RunAuction implements Step<void> {
  public readonly inputCodec = voidCodec;
  getStepType(): string { return 'RunAuction'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()], executeLoadAttributeMaps: [chunks] }; }
  waitFor(): Wait { return Wait.anyOf(bids.range(1, 50), Timer.byDuration(THIRTY_DAYS, 'inactivity')); }
  execute(ctx: Context): StepDecision {
    let s = state.get(ctx) ?? initial();
    for (const event of bids.results(ctx)) {
      if (event.kind === 'close') continue;
      const bid = event.bid;
      const sequence = s.nextSequence;
      const slot = key(sequence);
      const previous = chunks.get(ctx, slot) ?? [];
      const retained = previous.filter(b => b.sequence > sequence - 2000);
      chunks.set(ctx, slot, [...retained, {...bid, sequence}]);
      s = {...s, nextSequence: sequence + 1};
    }
    if (s.status === 'closing' && bids.size(ctx) === 0) {
      state.set(ctx, {...s, status:'ended'});
      return gracefulComplete();
    }
    if (ctx.hasTimerFired() && bids.size(ctx) === 0 && s.status === 'open') {
      state.set(ctx, {...s, status:'ended', reason:'inactivity'});
      return gracefulComplete();
    }
    state.set(ctx, s);
    return goTo(RunAuction, undefined);
  }
}
export class AuctionFlow implements Flow<void> {
  private readonly run = new RunAuction();
  getFlowType(): string { return 'AuctionFlow'; }
  getSteps() { return StepList.startStep(this.run); }
  getPersistenceSchema(): PersistenceSchema { return { attributes:[state, chunks], channels:[bids] }; }
  @rpc({ inputCodec: jsonCodec<BidInput>(), outputCodec: jsonCodec<BidResult>(), lockAttributes:[state.lock()] })
  placeBid(ctx: Context, bid: BidInput): RPCResult<BidResult> {
    if (typeof bid?.bidder !== 'string' || !bid.bidder.trim()) return {output:{accepted:false, reason:'A bidder is required.'}};
    if (typeof bid.amount !== 'number' || !Number.isFinite(bid.amount) || bid.amount <= 0) return {output:{accepted:false, reason:'The amount must be a positive US dollar amount.'}};
    if ((state.get(ctx) ?? initial()).status !== 'open') return {output:{accepted:false, reason:'The auction has ended.'}};
    bids.publish(ctx, {kind:'bid', bid});
    return {output:{accepted:true}};
  }
  @rpc({ inputCodec: jsonCodec<{note:string}>(), outputCodec: jsonCodec<BidResult>(), lockAttributes:[state.lock()] })
  closeAuction(ctx: Context, input: {note:string}): RPCResult<BidResult> {
    const s = state.get(ctx) ?? initial();
    if (s.status !== 'open') return {output:{accepted:false, reason:'The auction has ended.'}};
    state.set(ctx, {...s, status:'closing', reason:'seller', note:input.note});
    // Wake an idle writer so it can drain and finish.
    bids.publish(ctx, {kind:'close'});
    return {output:{accepted:true}};
  }
  @rpc({ inputCodec: jsonCodec<PageInput>(), outputCodec: jsonCodec<Page>(), loadAttributeMaps:[chunks] })
  getBidPage(ctx: Context, input: PageInput): RPCResult<Page> {
    const s = state.get(ctx) ?? initial();
    const before = input.before ?? s.nextSequence;
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid page cursor');
    const low = Math.max(1, s.nextSequence - 2000);
    const high = Math.min(before, s.nextSequence);
    const result: Bid[] = [];
    for (let n = high - 1; n >= low && result.length < 50; n--) {
      const bid = (chunks.get(ctx, key(n)) ?? []).find(b => b.sequence === n);
      if (bid) result.push(bid);
    }
    const last = result.at(-1)?.sequence;
    return {output:{bids:result, ...(last !== undefined && last > low ? {nextBefore:last} : {}), state:s}};
  }
}

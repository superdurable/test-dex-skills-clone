import { Attribute, type Context, declareRPCMethod, type Flow, goTo, gracefulComplete, jsonCodec, type PersistenceSchema, type RPCResult, type Step, type StepDecision, StepList, type StepOptions, Timer, Wait } from '@superdurable/dex';

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
export type Bid = { sequence: number; bidder: string; amount: number; acceptedAt: string };
export type End = { reason: 'seller'; note: string } | { reason: 'inactivity'; outcome: 'unsold' };
export type AuctionState = { bids: Bid[]; nextSequence: number; deadline: number; end?: End };
export type BidInput = { bidder: string; amount: number };
export type BidResult = { accepted: true; bid: Bid } | { accepted: false; reason: string };
export const auctionState = new Attribute<AuctionState>('auction-state', jsonCodec<AuctionState>());
function initial(context: Context): AuctionState { return { bids: [], nextSequence: 1, deadline: context.flowStartedAt.getTime() + INACTIVITY_MS }; }
function current(context: Context): AuctionState { return auctionState.get(context) ?? initial(context); }
function expire(state: AuctionState, now: number): AuctionState {
  return !state.end && now >= state.deadline ? { ...state, end: { reason: 'inactivity', outcome: 'unsold' } } : state;
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"End the auction after its latest inactivity deadline."
class AwaitInactivity implements Step<void> {
  getStepType(): string { return 'AwaitInactivity'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [auctionState.lock()] }; }
  waitFor(context: Context): Wait { return Wait.until(Timer.byDuration(Math.max(1, current(context).deadline - Date.now()))); }
  execute(context: Context): StepDecision {
    if (!context.hasTimerFired()) return goTo(AwaitInactivity, undefined);
    const state = expire(current(context), Date.now());
    if (state.end) { auctionState.set(context, state); return gracefulComplete(); }
    return goTo(AwaitInactivity, undefined);
  }
}
export class AuctionFlow implements Flow<void> {
  private readonly timer = new AwaitInactivity();
  getFlowType(): string { return 'AuctionFlow'; }
  getSteps(): StepList<void> { return StepList.startStep(this.timer); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [auctionState] }; }
  placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    if (typeof input?.bidder !== 'string' || !input.bidder.trim()) return { output: { accepted: false, reason: 'A bidder is required.' } };
    if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) return { output: { accepted: false, reason: 'The amount must be a positive US dollar amount.' } };
    const now = Date.now(); const state = expire(current(context), now);
    if (state.end) { auctionState.set(context, state); return { output: { accepted: false, reason: 'The auction has ended.' } }; }
    const bid: Bid = { sequence: state.nextSequence, bidder: input.bidder, amount: input.amount, acceptedAt: new Date(now).toISOString() };
    auctionState.set(context, { bids: [...state.bids, bid].slice(-2000), nextSequence: state.nextSequence + 1, deadline: now + INACTIVITY_MS });
    return { output: { accepted: true, bid } };
  }
  endAuction(context: Context, input: { note: string }): RPCResult<{ ended: boolean; end: End }> {
    const state = expire(current(context), Date.now());
    const end = state.end ?? { reason: 'seller' as const, note: input.note };
    auctionState.set(context, { ...state, end });
    return { output: { ended: !state.end, end } };
  }
}
declareRPCMethod(AuctionFlow, 'placeBid', { lockAttributes: [auctionState.lock()] });
declareRPCMethod(AuctionFlow, 'endAuction', { lockAttributes: [auctionState.lock()] });

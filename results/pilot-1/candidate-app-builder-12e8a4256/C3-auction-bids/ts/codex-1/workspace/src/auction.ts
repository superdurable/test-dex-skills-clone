import { Attribute, Context, declareRPCMethod, Flow, goTo, gracefulComplete, jsonCodec, PersistenceSchema, RPCResult, Step, StepList, StepOptions, StepDecision, StepMovement, Timer, Wait } from '@superdurable/dex';

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
export interface Bid { sequence: number; bidder: string; amount: number }
export interface AuctionState { status: 'open' | 'ended'; end?: { reason: 'seller' | 'inactivity'; note?: string }; deadline: number; nextSequence: number; bids: Bid[] }
export interface BidInput { bidder: string; amount: number }
export type BidResult = { accepted: true; bid: Bid } | { accepted: false; reason: string };
export const auctionState = new Attribute<AuctionState>('auction-state', jsonCodec<AuctionState>());
const lock = auctionState.lock();

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for the inactivity deadline and end the lot if it has not moved."
class WaitForInactivity implements Step<void> {
  getStepType(): string { return 'WaitForInactivity'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [lock] }; }
  waitFor(context: Context): Wait {
    const state = auctionState.get(context)!;
    return Wait.until(Timer.byDuration(Math.max(0, state.deadline - Date.now()), 'inactivity'));
  }
  execute(context: Context, _input: void): StepDecision {
    const state = auctionState.get(context)!;
    if (state.status === 'ended') return gracefulComplete();
    if (Date.now() < state.deadline) return goTo(WaitForInactivity, undefined);
    auctionState.set(context, { ...state, status: 'ended', end: { reason: 'inactivity' } });
    return gracefulComplete();
  }
}
export class AuctionFlow implements Flow<void> {
  private readonly wait = new WaitForInactivity();
  private readonly finish = new FinishAuction();

  getFlowType(): string { return 'AuctionFlow'; }
  getSteps(): StepList<void> { return StepList.startStep(this.wait).otherSteps(this.finish); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [auctionState] }; }
  placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    if (typeof input?.bidder !== 'string' || !input.bidder.trim()) return { output: { accepted: false, reason: 'Bidder is required' } };
    if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) return { output: { accepted: false, reason: 'Amount must be a positive finite number of US dollars' } };
    const state = auctionState.get(context)!;
    if (state.status !== 'open' || Date.now() >= state.deadline) return { output: { accepted: false, reason: 'Auction has ended' } };
    const bid = { sequence: state.nextSequence, bidder: input.bidder, amount: input.amount };
    auctionState.set(context, { ...state, deadline: Date.now() + INACTIVITY_MS, nextSequence: state.nextSequence + 1, bids: [...state.bids, bid].slice(-2000) });
    return { output: { accepted: true, bid } };
  }
  endAuction(context: Context, input: { note: string }): RPCResult<{ ended: boolean }> {
    const state = auctionState.get(context)!;
    if (state.status !== 'open' || Date.now() >= state.deadline) return { output: { ended: false } };
    auctionState.set(context, { ...state, status: 'ended', end: { reason: 'seller', note: input.note } });
    return { output: { ended: true }, cancelingSteps: [WaitForInactivity], nextSteps: [StepMovement.of(FinishAuction, undefined)] };
  }
  getAuction(context: Context): RPCResult<AuctionState> { return { output: auctionState.get(context)! }; }
  getDexSummary(context: Context): RPCResult<Record<string, unknown>> { return { output: {} }; }
  getDexDisplay(context: Context): RPCResult<Record<string, unknown>> { return { output: {} }; }
}
// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Finish the seller-closed auction."
class FinishAuction implements Step<void> {
  getStepType(): string { return 'FinishAuction'; }
  execute(_context: Context, _input: void): StepDecision { return gracefulComplete(); }
}
declareRPCMethod(AuctionFlow, 'placeBid', { lockAttributes: [lock] });
declareRPCMethod(AuctionFlow, 'endAuction', { lockAttributes: [lock] });
declareRPCMethod(AuctionFlow, 'getAuction', {});
declareRPCMethod(AuctionFlow, 'getDexSummary', {});
declareRPCMethod(AuctionFlow, 'getDexDisplay', {});

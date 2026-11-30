import { Attribute, booleanCodec, declareRPCMethod, gracefulComplete, goTo, jsonCodec, StepList, StepMovement, Timer, Wait, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
export interface Bid { sequence: number; bidder: string; amount: number }
export type Ending = { kind: 'seller'; note: string } | { kind: 'inactivity'; note: 'unsold' };
export interface AuctionState { bids: Bid[]; nextSequence: number; deadline: number; ending: Ending | null }
export type BidResult = { accepted: true; sequence: number } | { accepted: false; reason: string };
export interface BidInput { bidder: string; amount: number }
export interface Page { bids: Bid[]; nextBefore: number | null; ending: Ending | null; open: boolean }
const state = new Attribute('auction-state', jsonCodec<AuctionState>());
// Used only as a shared lock, never as data.
const auctionLock = new Attribute('auction-lock', booleanCodec);
export { state as auctionState };

function requiredState(context: Context): AuctionState {
  const value = state.get(context);
  if (!value) throw new Error('Auction state is missing');
  return value;
}
export function validateBid(input: BidInput): string | undefined {
  if (typeof input?.bidder !== 'string' || input.bidder.trim().length === 0) return 'A bidder is required';
  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) return 'Amount must be a positive US dollar amount';
  return undefined;
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Close the auction when its inactivity deadline passes."
class AwaitInactivity implements Step<void> {
  getStepType(): string { return 'AwaitInactivity'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [auctionLock.lock()] }; }
  waitFor(context: Context): Wait {
    return Wait.until(Timer.byDuration(Math.max(0, requiredState(context).deadline - Date.now()), 'inactivity'));
  }
  execute(context: Context): StepDecision {
    const current = requiredState(context);
    if (current.ending) return gracefulComplete(current.ending);
    // A skipped or early timer must not end the auction before the deadline.
    if (Date.now() < current.deadline) return goTo(AwaitInactivity, undefined);
    const ending: Ending = { kind: 'inactivity', note: 'unsold' };
    state.set(context, { ...current, ending });
    return gracefulComplete(ending);
  }
}

export class AuctionFlow implements Flow<void> {
  private readonly awaitInactivity = new AwaitInactivity();
  private readonly finishAuction = new FinishAuction();
  getFlowType(): string { return 'AuctionFlow'; }
  getSteps(): StepList<void> { return StepList.startStep<void>(this.awaitInactivity).otherSteps(this.finishAuction); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state, auctionLock] }; }
  placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    const reason = validateBid(input);
    if (reason) return { output: { accepted: false, reason } };
    const current = requiredState(context);
    if (current.ending || Date.now() >= current.deadline) return { output: { accepted: false, reason: 'Auction has ended' } };
    const sequence = current.nextSequence;
    const bid = { sequence, bidder: input.bidder, amount: input.amount };
    state.set(context, { ...current, bids: [...current.bids, bid].slice(-2000), nextSequence: sequence + 1, deadline: Date.now() + INACTIVITY_MS });
    return { output: { accepted: true, sequence }, cancelingSteps: [AwaitInactivity], nextSteps: [StepMovement.of(AwaitInactivity, undefined)] };
  }
  endAuction(context: Context, input: { note: string }): RPCResult<{ ended: boolean }> {
    const current = requiredState(context);
    if (current.ending || Date.now() >= current.deadline) return { output: { ended: false } };
    const ending: Ending = { kind: 'seller', note: input.note };
    state.set(context, { ...current, ending });
    return { output: { ended: true }, cancelingSteps: [AwaitInactivity], nextSteps: [StepMovement.of(FinishAuction, undefined)] };
  }
}
// A separate immediate Step closes the Flow after the seller's committed RPC.
// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Complete the auction after the seller ends it."
class FinishAuction implements Step<void> {
  getStepType(): string { return 'FinishAuction'; }
  execute(context: Context): StepDecision { return gracefulComplete(requiredState(context).ending); }
}
// Register the same Step instances for the lifetime of the Flow definition.

declareRPCMethod(AuctionFlow, 'placeBid', { lockAttributes: [auctionLock.lock()] });
declareRPCMethod(AuctionFlow, 'endAuction', { lockAttributes: [auctionLock.lock()] });

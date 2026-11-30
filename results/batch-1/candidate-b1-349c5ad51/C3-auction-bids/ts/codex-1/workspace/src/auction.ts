import { Attribute, AttributeMap, Channel, StepList, Timer, Wait, goTo, gracefulComplete, jsonCodec, declareRPCMethod, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface BidInput { bidder: string; amount: number }
export interface Bid extends BidInput { sequence: number }
interface AuctionState { phase: 'open' | 'closing' | 'ended'; next: number; note?: string; outcome?: 'seller' | 'unsold' }
type Command = { kind: 'bid'; bid: BidInput } | { kind: 'close' };
const state = new Attribute('auction-state', jsonCodec<AuctionState>());
export const chunks = new AttributeMap('bid-chunks', jsonCodec<Bid[]>());
const commands = new Channel('auction-commands', jsonCodec<Command>());
const CURRENT = 'current';
const initial = (): AuctionState => ({ phase: 'open', next: 1 });
const token = (n: number) => String(n).padStart(20, '0');

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Accept queued bids in order and end the auction when requested or inactive."
class AwaitAuction implements Step<void> {
  getStepType(): string { return 'AwaitAuction'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()], executeLoadAttributeMapInstances: [chunks.load(CURRENT)] }; }
  waitFor(): Wait { return Wait.anyOf(commands.forOne(), Timer.byDuration(30 * 24 * 60 * 60_000)); }
  execute(ctx: Context): StepDecision {
    let s = state.get(ctx) ?? initial();
    const command = commands.results(ctx)[0];
    if (command?.kind === 'bid') {
      const current = chunks.get(ctx, CURRENT) ?? [];
      const bid = { ...command.bid, sequence: s.next };
      const updated = [...current, bid];
      s = { ...s, next: s.next + 1 };
      if (updated.length === 50) {
        chunks.set(ctx, token(updated[0]!.sequence), updated);
        chunks.set(ctx, CURRENT, []);
        const expired = updated[0]!.sequence - 2000;
        if (expired > 0) chunks.delete(ctx, token(expired));
      } else chunks.set(ctx, CURRENT, updated);
      state.set(ctx, s);
    }
    if (s.phase === 'closing' && commands.size(ctx) === 0) {
      state.set(ctx, { ...s, phase: 'ended', outcome: 'seller' });
      return gracefulComplete('seller');
    }
    if (ctx.hasTimerFired() && s.phase === 'open' && commands.size(ctx) === 0) {
      state.set(ctx, { ...s, phase: 'ended', outcome: 'unsold' });
      return gracefulComplete('unsold');
    }
    return goTo(AwaitAuction, undefined);
  }
}

export class AuctionFlow implements Flow<void> {
  private readonly awaitAuction = new AwaitAuction();
  getFlowType(): string { return 'AuctionFlow'; }
  getSteps(): StepList<void> { return StepList.startStep(this.awaitAuction); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state, chunks], channels: [commands] }; }
  placeBid(ctx: Context, bid: BidInput): RPCResult<{accepted: boolean; reason?: string}> {
    if (!bid || typeof bid.bidder !== 'string' || !bid.bidder.trim()) return { output: { accepted: false, reason: 'Bidder is required' } };
    if (typeof bid.amount !== 'number' || !Number.isFinite(bid.amount) || bid.amount <= 0) return { output: { accepted: false, reason: 'Amount must be a positive US dollar value' } };
    if ((state.get(ctx) ?? initial()).phase !== 'open') return { output: { accepted: false, reason: 'Auction has ended' } };
    commands.publish(ctx, { kind: 'bid', bid });
    return { output: { accepted: true } };
  }
  endAuction(ctx: Context, input: { note: string }): RPCResult<boolean> {
    const s = state.get(ctx) ?? initial();
    if (s.phase !== 'open') return { output: false };
    state.set(ctx, { ...s, phase: 'closing', note: input.note });
    commands.publish(ctx, { kind: 'close' });
    return { output: true };
  }
}
declareRPCMethod(AuctionFlow, 'placeBid', { lockAttributes: [state.lock()] });
declareRPCMethod(AuctionFlow, 'endAuction', { lockAttributes: [state.lock()] });
export { state };

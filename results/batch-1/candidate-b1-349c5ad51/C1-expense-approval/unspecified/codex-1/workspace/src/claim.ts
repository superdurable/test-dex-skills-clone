import { Attribute, Channel, Context, AsyncContext, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export type Status = 'manager' | 'finance_director' | 'approved' | 'rejected' | 'paid';
export interface State { claim: Claim; status: Status; decision?: { source: 'manager' | 'finance_director' | 'automatic'; approved: boolean; comment?: string }; paymentNumber?: string }
export interface Decision { actor: string; source: 'manager' | 'finance_director'; approved: boolean; comment?: string }
export const state = new Attribute<State>('claim', jsonCodec<State>());
const decided = new Channel('decision', stringCodec);
const claimCodec = jsonCodec<Claim>();

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Initialize the claim and apply the automatic approval threshold."
class Initialize implements Step<Claim> {
  readonly inputCodec = claimCodec;
  getStepType() { return 'Initialize'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      state.set(ctx, { claim, status: 'approved', decision: { source: 'automatic', approved: true } });
      return goTo(Payroll, claim);
    }
    state.set(ctx, { claim, status: 'manager' });
    return goTo(AwaitManager, claim);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for a manager decision or escalate after three days."
class AwaitManager implements Step<Claim> {
  readonly inputCodec = claimCodec;
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()] }; }
  waitFor(): Wait { return Wait.anyOf(Timer.byDuration(3 * 24 * 60 * 60 * 1000, 'manager-deadline'), decided.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(Payroll, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    if (ctx.hasTimerFired()) { state.set(ctx, { ...current, status: 'finance_director' }); return goTo(AwaitDirector, claim); }
    throw new Error('Decision wake without a committed decision');
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait without a deadline for the finance director decision."
class AwaitDirector implements Step<Claim> {
  readonly inputCodec = claimCodec;
  getStepType() { return 'AwaitDirector'; }
  waitFor(): Wait { return Wait.until(decided.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(Payroll, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    throw new Error('Decision wake without a committed decision');
  }
}

// Fixed-result stand-in. A real payroll implementation must enforce idempotency by reference,
// including across timeouts and overlapping attempts, and respect the abort signal.
export async function reimburse(_claim: Claim, reference: string, _signal: AbortSignal): Promise<string> {
  return `PAY-${reference}`;
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse with a stable reference and keep retrying temporary payroll failures."
class Payroll implements Step<Claim> {
  readonly inputCodec = claimCodec;
  getStepType() { return 'Payroll'; }
  getStepOptions(): StepOptions { return { executeDurability: 'sync', executeMethodTimeoutMs: 24 * 60 * 60 * 1000, heartbeatTimeoutMs: 60000, executeRetry: { totalDurationMs: 365 * 24 * 60 * 60 * 1000, maximumIntervalMs: 60000 } }; }
  async execute(ctx: AsyncContext, claim: Claim): Promise<StepDecision> {
    const reference = `expense:${claim.claimNumber}`;
    for (;;) {
      ctx.cancellationSignal.throwIfAborted();
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10000)]);
        const number = await reimburse(claim, reference, signal);
        state.set(ctx, { ...state.get(ctx)!, status: 'paid', paymentNumber: number });
        return gracefulComplete('paid');
      } catch (error) {
        ctx.cancellationSignal.throwIfAborted();
        await ctx.recordHeartbeat(undefined);
        await delay(30000, undefined, { signal: ctx.cancellationSignal });
      }
    }
  }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly manager = new AwaitManager();
  private readonly director = new AwaitDirector();
  private readonly payroll = new Payroll();
  private readonly initial = new Initialize();
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.initial).otherSteps(this.manager, this.director, this.payroll); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [decided] }; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<{ accepted: boolean; reason?: string }> {
    const current = state.get(ctx);
    if (!current) return { output: { accepted: false, reason: 'Claim is initializing' } };
    const expected = current.status === 'manager' ? current.claim.manager : current.status === 'finance_director' ? current.claim.financeDirector : undefined;
    if (!expected || decision.source !== current.status || decision.actor !== expected)
      return { output: { accepted: false, reason: 'Decision is no longer available to this actor' } };
    if (typeof decision.approved !== 'boolean' || (decision.comment !== undefined && typeof decision.comment !== 'string')) throw new TypeError('Invalid decision');
    state.set(ctx, { ...current, status: decision.approved ? 'approved' : 'rejected', decision: { source: decision.source, approved: decision.approved, ...(decision.comment === undefined ? {} : { comment: decision.comment }) } });
    decided.publish(ctx, 'decided');
    return { output: { accepted: true } };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', { lockAttributes: [state.lock()] });

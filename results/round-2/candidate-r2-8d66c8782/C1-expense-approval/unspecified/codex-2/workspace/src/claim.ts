import { Attribute, Channel, Timer, Wait, StepList, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export interface Decision { actor: string; source: 'manager' | 'finance_director'; outcome: 'approved' | 'rejected'; comment?: string }
export interface ClaimState { claim: Claim; status: 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid'; decision?: Decision | { source: 'automatic'; outcome: 'approved' }; paymentNumber?: string }
export interface DecisionResult { accepted: boolean; reason?: string }
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<string>;
const state = new Attribute('claim-state', jsonCodec<ClaimState>());
const managerDecision = new Channel('manager-decision', stringCodec);
const directorDecision = new Channel('director-decision', stringCodec);
const locks: StepOptions = { executeLockAttributes: [state.lock()] };

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
class RegisterClaim implements Step<Claim> {
  getStepType() { return 'RegisterClaim'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50_000) {
      state.set(ctx, { claim, status: 'approved', decision: { source: 'automatic', outcome: 'approved' } });
      return goTo(PayClaim, claim);
    }
    state.set(ctx, { claim, status: 'awaiting_manager' });
    return goTo(AwaitManager, claim);
  }
}
// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait three days for the manager or escalate to the finance director."
class AwaitManager implements Step<Claim> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions() { return locks; }
  waitFor() { return Wait.anyOf(managerDecision.forOne(), Timer.byDuration(3 * 24 * 60 * 60_000, 'manager-deadline')); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(PayClaim, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    if (ctx.hasTimerFired()) {
      state.set(ctx, { ...current, status: 'awaiting_finance_director' });
      return goTo(AwaitDirector, claim);
    }
    throw new Error('Manager wait ended without a decision or deadline');
  }
}
// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director."
class AwaitDirector implements Step<Claim> {
  getStepType() { return 'AwaitDirector'; }
  getStepOptions() { return locks; }
  waitFor() { return Wait.until(directorDecision.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(PayClaim, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    throw new Error('Director wait ended without a decision');
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Retry the idempotent payroll payment until it succeeds."
class PayClaim implements Step<Claim> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'PayClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 86_400_000, heartbeatTimeoutMs: 60_000, executeDurability: 'sync', executeRetry: { totalDurationMs: 315_360_000_000, maximumIntervalMs: 60_000 } }; }
  async execute(ctx: AsyncContext, claim: Claim): Promise<StepDecision> {
    const reference = `expense:${claim.claimNumber}`;
    const payroll = this.payroll;
    for (;;) {
      ctx.cancellationSignal.throwIfAborted();
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10_000)]);
        const paymentNumber = await payroll(claim, reference, signal);
        state.set(ctx, { ...state.get(ctx)!, status: 'paid', paymentNumber });
        return gracefulComplete('paid');
      } catch (error) {
        ctx.cancellationSignal.throwIfAborted();
        await ctx.recordHeartbeat({ reference });
        await delay(10_000, undefined, { signal: ctx.cancellationSignal });
      }
    }
  }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly register = new RegisterClaim();
  private readonly manager = new AwaitManager();
  private readonly director = new AwaitDirector();
  private readonly pay: PayClaim;
  constructor(payroll: Payroll) { this.pay = new PayClaim(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps() { return StepList.startStep(this.register).otherSteps(this.manager, this.director, this.pay); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [managerDecision, directorDecision] }; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<DecisionResult> {
    const current = state.get(ctx);
    if (!current) return { output: { accepted: false, reason: 'Claim is not ready' } };
    const allowed = decision.source === 'manager' ? current.status === 'awaiting_manager' && decision.actor === current.claim.manager : decision.source === 'finance_director' && current.status === 'awaiting_finance_director' && decision.actor === current.claim.financeDirector;
    if (!allowed || !['approved', 'rejected'].includes(decision.outcome)) return { output: { accepted: false, reason: 'Decision is not eligible or another decision already counted' } };
    state.set(ctx, { ...current, status: decision.outcome, decision });
    if (decision.source === 'manager') managerDecision.publish(ctx, 'decided');
    else directorDecision.publish(ctx, 'decided');
    return { output: { accepted: true } };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', { lockAttributes: [state.lock()] });
export { state as claimState };

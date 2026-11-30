import { Attribute, Channel, Timer, Wait, StepList, declareRPCMethod, goTo, gracefulComplete, jsonCodec, ExecuteFailure, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export interface Decision { actor: string; role: 'manager' | 'financeDirector'; outcome: 'approved' | 'rejected'; comment?: string }
export interface ClaimState { claim: Claim; status: 'awaitingManager' | 'awaitingFinanceDirector' | 'approved' | 'rejected' | 'paid'; decision?: Decision | { role: 'automatic'; outcome: 'approved' }; paymentNumber?: string }
const state = new Attribute<ClaimState>('claim', jsonCodec<ClaimState>());
const managerSignal = new Channel('manager-decision', jsonCodec<null>());
const directorSignal = new Channel('director-decision', jsonCodec<null>());
const lock = [state.lock()];
export { state };

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Initialize the claim and apply the automatic approval threshold."
class Initialize implements Step<Claim> {
  getStepType() { return 'Initialize'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: lock }; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      state.set(ctx, { claim, status: 'approved', decision: { role: 'automatic', outcome: 'approved' } });
      return goTo(Reimburse, claim);
    }
    state.set(ctx, { claim, status: 'awaitingManager' });
    return goTo(AwaitManager, claim);
  }
}
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager or the three day escalation deadline."
class AwaitManager implements Step<Claim> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: lock }; }
  waitFor() { return Wait.anyOf(Timer.byDuration(3 * 24 * 60 * 60 * 1000, 'manager-deadline'), managerSignal.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(Reimburse, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    if (ctx.hasTimerFired()) {
      state.set(ctx, { ...current, status: 'awaitingFinanceDirector' });
      return goTo(AwaitDirector, claim);
    }
    throw new Error('Manager signal without a committed decision');
  }
}
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait without a deadline for the finance director."
class AwaitDirector implements Step<Claim> {
  getStepType() { return 'AwaitDirector'; }
  waitFor() { return Wait.allOf(directorSignal.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    if (current.status === 'approved') return goTo(Reimburse, claim);
    if (current.status === 'rejected') return gracefulComplete('rejected');
    throw new Error('Director signal without a committed decision');
  }
}
// Fixed stand-in for an idempotent payroll API. Real payroll must persist reference deduplication.
async function payPayroll(reference: string, _claim: Claim, _signal: AbortSignal): Promise<string> { return `PAY-${reference}`; }
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse with a stable payroll reference and persist the payment number."
class Reimburse implements Step<Claim> {
  getStepType() { return 'Reimburse'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30000, executeDurability: 'sync', executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 60000, totalDurationMs: 14400000 }, executeFailure: ExecuteFailure.proceedTo(RetryPayroll) }; }
  async execute(ctx: Context, claim: Claim): Promise<StepDecision> {
    const paymentNumber = await payPayroll(`expense:${claim.claimNumber}`, claim, ctx.cancellationSignal);
    state.set(ctx, { ...state.get(ctx)!, status: 'paid', paymentNumber });
    return gracefulComplete('paid');
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Continue payroll recovery after a retry window is exhausted."
class RetryPayroll implements Step<Claim> {
  getStepType() { return 'RetryPayroll'; }
  execute(_ctx: Context, claim: Claim): StepDecision { return goTo(Reimburse, claim); }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly initial = new Initialize(); private readonly manager = new AwaitManager(); private readonly director = new AwaitDirector(); private readonly pay = new Reimburse(); private readonly retry = new RetryPayroll();
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps() { return StepList.startStep(this.initial).otherSteps(this.manager, this.director, this.pay, this.retry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [managerSignal, directorSignal] }; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<{accepted: boolean; reason?: string}> {
    const current = state.get(ctx);
    if (!current) return { output: { accepted: false, reason: 'Claim is initializing; retry.' } };
    const authorized = decision.role === 'manager' ? current.status === 'awaitingManager' && decision.actor === current.claim.manager : decision.role === 'financeDirector' && current.status === 'awaitingFinanceDirector' && decision.actor === current.claim.financeDirector;
    if (!authorized || (decision.outcome !== 'approved' && decision.outcome !== 'rejected')) return { output: { accepted: false, reason: 'Decision is no longer eligible or actor is unauthorized.' } };
    state.set(ctx, { ...current, status: decision.outcome, decision });
    if (decision.role === 'manager') managerSignal.publish(ctx, null);
    else directorSignal.publish(ctx, null);
    return { output: { accepted: true } };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', { lockAttributes: lock, isTransactional: true });

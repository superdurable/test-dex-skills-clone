import { Attribute, Channel, Timer, Wait, StepList, declareRPCMethod, goTo, gracefulComplete, jsonCodec, voidCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export type Role = 'manager' | 'finance-director';
export interface Decision { actor: string; role: Role; outcome: 'approved' | 'rejected'; comment?: string; requestId?: string }
export interface ClaimState { claim: Claim; status: 'awaiting-manager' | 'awaiting-finance-director' | 'approved' | 'rejected' | 'paid'; decision?: Decision; paymentNumber?: string }
export interface Payroll { pay(claim: Claim, reference: string, signal: AbortSignal): Promise<string> }
export const claimState = new Attribute('claim-state', jsonCodec<ClaimState>());
const managerDecision = new Channel('manager-decision', voidCodec);
const directorDecision = new Channel('director-decision', voidCodec);

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
class SubmitClaim implements Step<Claim> {
  getStepType() { return 'SubmitClaim'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      claimState.set(ctx, { claim, status: 'approved' });
      return goTo(ReimburseClaim, undefined);
    }
    claimState.set(ctx, { claim, status: 'awaiting-manager' });
    return goTo(AwaitManager, undefined);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for a manager decision or escalate after three days."
class AwaitManager implements Step<void> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  waitFor(): Wait { return Wait.anyOf(managerDecision.forOne(), Timer.byDuration(3 * 24 * 60 * 60_000, 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'approved') return goTo(ReimburseClaim, undefined);
    if (state.status === 'rejected') return gracefulComplete('rejected');
    if (ctx.hasTimerFired()) {
      claimState.set(ctx, { ...state, status: 'awaiting-finance-director' });
      return goTo(AwaitDirector, undefined);
    }
    throw new Error('Manager wait resolved without a decision');
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait without a deadline for the finance director decision."
class AwaitDirector implements Step<void> {
  getStepType() { return 'AwaitDirector'; }
  waitFor(): Wait { return Wait.until(directorDecision.forOne()); }
  execute(ctx: Context): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'approved') return goTo(ReimburseClaim, undefined);
    if (state.status === 'rejected') return gracefulComplete('rejected');
    throw new Error('Director wait resolved without a decision');
  }
}
// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Retry the idempotent payroll payment until a payment number is received."
class ReimburseClaim implements Step<void> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'ReimburseClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 24 * 60 * 60_000, heartbeatTimeoutMs: 60_000, executeDurability: 'sync', executeRetry: { maximumAttempts: 0, totalDurationMs: 365 * 24 * 60 * 60_000 } }; }
  async execute(ctx: AsyncContext): Promise<StepDecision> {
    const state = claimState.get(ctx)!;
    const reference = `expense:${ctx.flowId}`;
    for (;;) {
      if (ctx.cancellationSignal.aborted) throw new Error('Payment attempt canceled');
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10_000)]);
        const paymentNumber = await this.payroll.pay(state.claim, reference, signal);
        if (!paymentNumber) throw new Error('Payroll returned an empty payment number');
        claimState.set(ctx, { ...state, status: 'paid', paymentNumber });
        return gracefulComplete('paid');
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat(undefined);
        await sleep(10_000, undefined, { signal: ctx.cancellationSignal });
      }
    }
  }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly submit = new SubmitClaim();
  private readonly manager = new AwaitManager();
  private readonly director = new AwaitDirector();
  private readonly reimburse: ReimburseClaim;
  constructor(payroll: Payroll) { this.reimburse = new ReimburseClaim(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.submit).otherSteps(this.manager, this.director, this.reimburse); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [claimState], channels: [managerDecision, directorDecision] }; }
  submitDecision(ctx: Context, decision: Decision): RPCResult<{ accepted: boolean; reason?: string }> {
    const state = claimState.get(ctx);
    if (!state) return { output: { accepted: false, reason: 'Claim is not ready' } };
    if (decision.requestId && state.decision?.requestId === decision.requestId) return { output: { accepted: true } };
    const expected = state.status === 'awaiting-manager' ? 'manager' : state.status === 'awaiting-finance-director' ? 'finance-director' : undefined;
    const actor = expected === 'manager' ? state.claim.manager : state.claim.financeDirector;
    if (!expected || decision.role !== expected || decision.actor !== actor || !['approved', 'rejected'].includes(decision.outcome)) return { output: { accepted: false, reason: 'Decision not accepted: claim is no longer awaiting this decision or actor is not authorized' } };
    claimState.set(ctx, { ...state, status: decision.outcome, decision });
    if (expected === 'manager') managerDecision.publish(ctx, undefined); else directorDecision.publish(ctx, undefined);
    return { output: { accepted: true } };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'submitDecision', { lockAttributes: [claimState.lock()] });

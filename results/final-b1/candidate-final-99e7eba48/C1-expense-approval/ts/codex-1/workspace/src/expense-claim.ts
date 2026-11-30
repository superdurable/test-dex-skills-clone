import { Attribute, Channel, Timer, Wait, StepList, jsonCodec, declareRPCMethod, goTo, gracefulComplete, type Context, type AsyncContext, type Flow, type Step, type StepDecision, type PersistenceSchema, type StepOptions } from '@superdurable/dex';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Claim { claimNumber: string; employee: string; manager: string; amountCents: number; description: string }
export type Role = 'manager' | 'finance_director';
export interface Decision { id: string; actor: string; role: Role; outcome: 'approved' | 'rejected'; comment?: string }
export interface ClaimState { claim: Claim; status: 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid'; decision?: Decision; paymentNumber?: string }
export const FINANCE_DIRECTOR = 'finance-director';
const claimCodec = jsonCodec<Claim>();
const decisionCodec = jsonCodec<Decision>();
export const claimState = new Attribute('claim-state', jsonCodec<ClaimState>());
const managerDecisions = new Channel('manager-decisions', decisionCodec);
const directorDecisions = new Channel('director-decisions', decisionCodec);

// dex:group group-id:assessment group-label:"Assessment"
// dex:explanation text:"Apply the automatic approval threshold to the submitted claim."
class AssessClaim implements Step<Claim> {
  inputCodec = claimCodec;
  getStepType() { return 'AssessClaim'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      claimState.set(ctx, {claim, status: 'approved'});
      return goTo(ReimburseClaim, claim);
    }
    claimState.set(ctx, {claim, status: 'awaiting_manager'});
    return goTo(AwaitManagerDecision, claim);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait three days for the manager or escalate to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  inputCodec = claimCodec;
  getStepType() { return 'AwaitManagerDecision'; }
  waitFor(): Wait { return Wait.anyOf(Timer.byDuration(3 * 24 * 60 * 60 * 1000, 'manager-deadline'), managerDecisions.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (ctx.hasTimerFired()) {
      claimState.set(ctx, {claim, status:'awaiting_finance_director'});
      return goTo(AwaitDirectorDecision, claim);
    }
    const [decision] = managerDecisions.results(ctx);
    if (!decision) throw new Error('Missing manager decision');
    claimState.set(ctx, {claim, status:decision.outcome, decision});
    if (decision.outcome === 'approved') return goTo(ReimburseClaim, claim);
    return gracefulComplete('rejected');
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for the finance director to decide the escalated claim."
class AwaitDirectorDecision implements Step<Claim> {
  inputCodec = claimCodec;
  getStepType() { return 'AwaitDirectorDecision'; }
  waitFor(): Wait { return Wait.until(directorDecisions.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const [decision] = directorDecisions.results(ctx);
    if (!decision) throw new Error('Missing finance director decision');
    claimState.set(ctx, {claim, status:decision.outcome, decision});
    if (decision.outcome === 'approved') return goTo(ReimburseClaim, claim);
    return gracefulComplete('rejected');
  }
}

// The actual payroll integration must honor the stable reference across retries.
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<string>;
export const fixedPayroll: Payroll = async (_claim, reference) => `PAY-${reference}`;
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the approved claim using a stable payroll reference."
class ReimburseClaim implements Step<Claim> {
  inputCodec = claimCodec;
  constructor(private payroll: Payroll) {}
  getStepType() { return 'ReimburseClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 24*60*60*1000, heartbeatTimeoutMs: 60000, executeDurability:'sync', executeRetry:{maximumAttempts:1000, totalDurationMs:365*24*60*60*1000} }; }
  async execute(ctx: AsyncContext, claim: Claim): Promise<StepDecision> {
    const reference = `expense:${claim.claimNumber}`;
    while (true) {
      if (ctx.cancellationSignal.aborted) throw new Error('Payment attempt cancelled');
      let paymentNumber: string;
      const payroll = this.payroll;
      try {
        paymentNumber = await payroll(claim, reference, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10000)]));
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat({reference});
        await sleep(10000, undefined, {signal:ctx.cancellationSignal});
        continue;
      }
        const current = claimState.get(ctx);
        if (!current) throw new Error('Missing claim state');
        claimState.set(ctx, {...current, status:'paid', paymentNumber});
        return gracefulComplete('paid');
    }
  }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private assess = new AssessClaim();
  private manager = new AwaitManagerDecision();
  private director = new AwaitDirectorDecision();
  private reimburse: ReimburseClaim;
  constructor(payroll: Payroll = fixedPayroll) { this.reimburse = new ReimburseClaim(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps() { return StepList.startStep(this.assess).otherSteps(this.manager, this.director, this.reimburse); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[claimState], channels:[managerDecisions,directorDecisions]}; }
  submitDecision(ctx: Context, decision: Decision): void {
    const state = claimState.get(ctx);
    if (!state || (decision.outcome !== 'approved' && decision.outcome !== 'rejected') || !decision.id || (decision.comment !== undefined && typeof decision.comment !== 'string')) throw new Error('Invalid decision');
    if (decision.role === 'manager' && decision.actor === state.claim.manager && state.status === 'awaiting_manager') managerDecisions.publish(ctx, decision);
    else if (decision.role === 'finance_director' && decision.actor === FINANCE_DIRECTOR && state.status === 'awaiting_finance_director') directorDecisions.publish(ctx, decision);
    else throw new Error('Decision is not permitted for the current state');
  }
}
declareRPCMethod(ExpenseClaimFlow, 'submitDecision', {inputCodec:decisionCodec});

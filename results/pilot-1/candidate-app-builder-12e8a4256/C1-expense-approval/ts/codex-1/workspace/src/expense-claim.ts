import { Attribute, Channel, stringCodec, StepList, Timer, Wait, StepMovement, ExecuteFailure, declareRPCMethod, deadEnd, goTo, gracefulComplete, jsonCodec, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export interface Decision { actor: string; role: 'manager' | 'financeDirector'; outcome: 'approved' | 'rejected'; comment?: string }
export interface ClaimState { claim: Claim; status: 'manager' | 'financeDirector' | 'approved' | 'rejected' | 'paid'; deadline: number; decision?: Decision; paymentNumber?: string }
export interface DecisionResult { accepted: boolean; reason?: string }
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<string>;
export const claimState = new Attribute<ClaimState>('claim-state', jsonCodec<ClaimState>());
const DAY = 86400000;
const directorHold = new Channel('director-hold', stringCodec);

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record the claim and route it by amount."
class SubmitClaim implements Step<Claim> {
  getStepType() { return 'SubmitClaim'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    const state: ClaimState = { claim, status: claim.amountCents <= 50000 ? 'approved' : 'manager', deadline: ctx.flowStartedAt.getTime() + 3 * DAY };
    claimState.set(ctx, state);
    if (state.status === 'approved') return goTo(PayClaim, claim);
    return goTo(WaitForManager, claim);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Escalate an undecided claim when the manager deadline passes."
class WaitForManager implements Step<Claim> {
  getStepType() { return 'WaitForManager'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  waitFor(ctx: Context): Wait { return Wait.until(Timer.byDuration(Math.max(0, ctx.flowStartedAt.getTime() + 3 * DAY - Date.now()), 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    const state = claimState.get(ctx);
    if (state?.status === 'manager') claimState.set(ctx, { ...state, status: 'financeDirector' });
    return goTo(WaitForDirector, undefined);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Keep the claim open while the finance director decides."
class WaitForDirector implements Step<void> {
  getStepType() { return 'WaitForDirector'; }
  waitFor(): Wait { return Wait.until(directorHold.forOne()); }
  execute(): StepDecision { return deadEnd(); }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the approved claim using a stable payroll reference."
class PayClaim implements Step<Claim> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'PayClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30000, executeDurability: 'sync', executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 60000, totalDurationMs: 86400000 }, executeFailure: ExecuteFailure.proceedTo(RetryPayment) }; }
  async execute(ctx: Context, claim: Claim): Promise<StepDecision> {
    const payroll = this.payroll;
    const paymentNumber = await payroll(claim, `expense:${ctx.flowId}`, ctx.cancellationSignal);
    const state = claimState.get(ctx)!;
    claimState.set(ctx, { ...state, status: 'paid', paymentNumber });
    return gracefulComplete(paymentNumber);
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Resume reimbursement after a prolonged payroll outage."
class RetryPayment implements Step<Claim> {
  getStepType() { return 'RetryPayment'; }
  execute(_ctx: Context, claim: Claim): StepDecision { return goTo(PayClaim, claim); }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly submit = new SubmitClaim();
  private readonly wait = new WaitForManager();
  private readonly director = new WaitForDirector();
  private readonly pay: PayClaim;
  private readonly retry = new RetryPayment();
  constructor(payroll: Payroll) { this.pay = new PayClaim(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.submit).otherSteps(this.wait, this.director, this.pay, this.retry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [claimState], channels: [directorHold] }; }
  submitDecision(ctx: Context, decision: Decision): RPCResult<DecisionResult> {
    let state = claimState.get(ctx);
    if (!state) return { output: { accepted: false, reason: 'Claim is not ready' } };
    if (state.status === 'manager' && Date.now() >= state.deadline) {
      state = { ...state, status: 'financeDirector' };
      claimState.set(ctx, state);
    }
    if (decision.outcome !== 'approved' && decision.outcome !== 'rejected') return { output: { accepted: false, reason: 'Invalid decision' } };
    if (decision.role !== state.status || decision.actor !== (state.status === 'manager' ? state.claim.manager : state.status === 'financeDirector' ? state.claim.financeDirector : '')) return { output: { accepted: false, reason: 'Decision not accepted: claim is no longer assigned to this person' } };
    state = { ...state, status: decision.outcome, decision };
    claimState.set(ctx, state);
    if (decision.outcome === 'approved') return { output: { accepted: true }, cancelingSteps: [WaitForManager, WaitForDirector], nextSteps: [StepMovement.of(PayClaim, state.claim)] };
    return { output: { accepted: true }, cancelingSteps: [WaitForManager, WaitForDirector] };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'submitDecision', { lockAttributes: [claimState.lock()] });

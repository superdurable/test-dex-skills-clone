import { Attribute, StepList, StepMovement, Timer, Wait, deadEnd, declareRPCMethod, goTo, gracefulComplete, jsonCodec, ExecuteFailure, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Claim { claimNumber: string; employee: string; manager: string; amountCents: number; description: string }
export type Status = 'manager' | 'finance_director' | 'approved' | 'rejected' | 'paid';
export interface ClaimState { claim: Claim; status: Status; decision?: { source: 'manager' | 'finance_director' | 'automatic'; outcome: 'approved' | 'rejected'; comment?: string }; paymentNumber?: string }
export interface Decision { actor: string; source: 'manager' | 'finance_director'; outcome: 'approved' | 'rejected'; comment?: string }
export type DecisionResult = { accepted: boolean; reason?: string };
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<string>;
export const claimState = new Attribute<ClaimState>('claim-state', jsonCodec<ClaimState>());
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Starts automatic reimbursement or the manager deadline."
class StartClaim implements Step<Claim> {
  getStepType() { return 'StartClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  execute(ctx: Context, _claim: Claim): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'approved' && state.decision?.source === 'automatic') return goTo(PayClaim, undefined);
    if (state.status === 'manager') return goTo(EscalateClaim, undefined);
    return deadEnd();
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Escalates undecided claims after the manager deadline."
class EscalateClaim implements Step<void> {
  getStepType() { return 'EscalateClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  waitFor(ctx: Context): Wait { return Wait.until(Timer.byDuration(Math.max(0, ctx.flowStartedAt.getTime() + THREE_DAYS - Date.now()), 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'manager') claimState.set(ctx, { ...state, status: 'finance_director' });
    return deadEnd();
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pays with a stable payroll reference and records the payment number."
class PayClaim implements Step<void> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'PayClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30000, heartbeatTimeoutMs: 30000, executeDurability: 'sync', executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 60000, totalDurationMs: 24 * 60 * 60 * 1000 }, executeFailure: ExecuteFailure.proceedTo(RetryPayment) }; }
  async execute(ctx: Context): Promise<StepDecision> {
    const state = claimState.get(ctx)!;
    const number = await this.payroll(state.claim, `expense:${ctx.flowId}`, ctx.cancellationSignal);
    if (!number) throw new Error('Payroll returned an empty payment number');
    claimState.set(ctx, { ...state, status: 'paid', paymentNumber: number });
    return gracefulComplete();
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Keeps payment retries alive after an extended outage."
class RetryPayment implements Step<void> {
  getStepType() { return 'RetryPayment'; }
  execute(): StepDecision { return goTo(PayClaim, undefined); }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly start = new StartClaim();
  private readonly escalate = new EscalateClaim();
  private readonly pay: PayClaim;
  private readonly retry = new RetryPayment();
  constructor(payroll: Payroll, private readonly director: string) { this.pay = new PayClaim(payroll); }
  getFlowType() { return 'ExpenseClaim'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.start).otherSteps(this.escalate, this.pay, this.retry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [claimState] }; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<DecisionResult> {
    let state = claimState.get(ctx)!;
    if (state.status === 'manager' && Date.now() >= ctx.flowStartedAt.getTime() + THREE_DAYS) {
      state = { ...state, status: 'finance_director' };
      claimState.set(ctx, state);
    }
    if (state.status !== decision.source) return { output: { accepted: false, reason: 'Claim is no longer awaiting this role.' } };
    if (decision.actor !== (decision.source === 'manager' ? state.claim.manager : this.director)) return { output: { accepted: false, reason: 'Actor is not authorized for this claim.' } };
    const next: ClaimState = { ...state, status: decision.outcome, decision: { source: decision.source, outcome: decision.outcome, ...(decision.comment === undefined ? {} : { comment: decision.comment }) } };
    claimState.set(ctx, next);
    return { output: { accepted: true }, cancelingSteps: [EscalateClaim], ...(decision.outcome === 'approved' ? { nextSteps: [StepMovement.of(PayClaim, undefined)] } : {}) };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', { lockAttributes: [claimState.lock()] });

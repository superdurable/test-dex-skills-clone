import { Attribute, Channel, Context, ExecuteFailure, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec } from '@superdurable/dex';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export type Decision = { requestId: string; actor: string; role: 'manager' | 'financeDirector'; outcome: 'approved' | 'rejected'; comment?: string };
export type ClaimState = { claim: Claim; status: 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid'; decision?: Decision; paymentNumber?: string };
export type DecisionResult = { accepted: boolean; reason?: string };
const keepOpen = new Channel('keep-open', jsonCodec<unknown>());
export const claimState = new Attribute<ClaimState>('claim-state', jsonCodec<ClaimState>());
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
export interface Payroll { pay(claim: Claim, reference: string, signal: AbortSignal): Promise<{ paymentNumber: string }> }

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Routes an auto-approved claim to payroll or waits for escalation."
class StartClaim implements Step<Claim> {
  getStepType() { return 'StartClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  execute(ctx: Context, claim: Claim): StepDecision { const state = claimState.get(ctx)!; if (state.status === 'awaiting_manager') return goTo(EscalateClaim, claim); if (state.status === 'awaiting_finance_director') return goTo(AwaitDirector, claim); if (claim.amountCents <= 50000 && state.status === 'approved') return goTo(PayClaim, claim); return gracefulComplete(); }
}
// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Escalates an undecided claim after the manager's three-day window."
class EscalateClaim implements Step<Claim> {
  getStepType() { return 'EscalateClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  waitFor(ctx: Context): Wait { return Wait.until(Timer.byDuration(Math.max(1, ctx.flowStartedAt.getTime() + THREE_DAYS - Date.now()), 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'awaiting_manager') claimState.set(ctx, { ...state, status: 'awaiting_finance_director' });
    return state.status === 'awaiting_manager' || state.status === 'awaiting_finance_director' ? goTo(AwaitDirector, state.claim) : gracefulComplete();
  }
}
// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Keeps the claim open until the finance director decides."
class AwaitDirector implements Step<Claim> {
  getStepType() { return 'AwaitDirector'; }
  waitFor(): Wait { return Wait.until(keepOpen.forOne()); }
  execute(): StepDecision { return gracefulComplete(); }
}
// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Pays an approved claim using a stable payroll idempotency reference."
class PayClaim implements Step<Claim> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'PayClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30000, heartbeatTimeoutMs: 30000, executeDurability: 'sync', executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 60000, totalDurationMs: 86400000 }, executeFailure: ExecuteFailure.proceedTo(RetryPayment) }; }
  async execute(ctx: Context, claim: Claim): Promise<StepDecision> {
    const payment = await this.payroll.pay(claim, `expense:${claim.claimNumber}`, ctx.cancellationSignal);
    const state = claimState.get(ctx)!;
    claimState.set(ctx, { ...state, status: 'paid', paymentNumber: payment.paymentNumber });
    return gracefulComplete();
  }
}
// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Starts a fresh retry window when payroll remains unavailable."
class RetryPayment implements Step<Claim> {
  getStepType() { return 'RetryPayment'; }
  execute(_ctx: Context, claim: Claim): StepDecision { return goTo(PayClaim, claim); }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly start = new StartClaim(); private readonly escalate = new EscalateClaim(); private readonly pay: PayClaim; private readonly retry = new RetryPayment(); private readonly awaitDirector = new AwaitDirector();
  constructor(payroll: Payroll) { this.pay = new PayClaim(payroll); }
  getFlowType() { return 'ExpenseClaim'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.start).otherSteps(this.escalate, this.awaitDirector, this.pay, this.retry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [claimState], channels: [keepOpen] }; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<DecisionResult> {
    let state = claimState.get(ctx)!;
    if (state.status === 'awaiting_manager' && Date.now() >= ctx.flowStartedAt.getTime() + THREE_DAYS) {
      state = { ...state, status: 'awaiting_finance_director' }; claimState.set(ctx, state);
    }
    const expected = state.status === 'awaiting_manager' ? 'manager' : state.status === 'awaiting_finance_director' ? 'financeDirector' : undefined;
    if (!expected || decision.role !== expected || decision.actor !== state.claim[expected]) return { output: { accepted: false, reason: 'Claim is no longer awaiting a decision from this person.' } };
    claimState.set(ctx, { ...state, status: decision.outcome, decision });
    return { output: { accepted: true }, cancelingSteps: [EscalateClaim, AwaitDirector], ...(decision.outcome === 'approved' ? { nextSteps: [StepMovement.of(PayClaim, state.claim)] } : {}) };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', { lockAttributes: [claimState.lock()] });

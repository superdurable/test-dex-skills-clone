import { Attribute, Channel, Timer, Wait, StepList, goTo, gracefulComplete, jsonCodec, declareRPCMethod, type Context, type AsyncContext, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';

export type Claim = { claimNumber: string; employee: string; manager: string; amountCents: number; description: string };
export type Role = 'manager' | 'finance-director';
export type Decision = { actor: string; role: Role; approved: boolean; comment?: string };
export type ClaimState = { claim: Claim; status: 'awaiting-manager' | 'awaiting-finance-director' | 'approved' | 'rejected' | 'paid'; decision?: Decision; paymentNumber?: string };
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<{ paymentNumber: string }>;
const state = new Attribute('claim-state', jsonCodec<ClaimState>());
const managerDecision = new Channel('manager-decision', jsonCodec<Decision>());
const directorDecision = new Channel('director-decision', jsonCodec<Decision>());
export const claimState = state;

// Fixed-result substitute for the payroll service. A real implementation must honor reference idempotency.
export const fixedPayroll: Payroll = async (_claim, reference, _signal) => ({ paymentNumber: `PAY-${reference}` });

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
class Intake implements Step<Claim> {
  getStepType() { return 'Intake'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      state.set(ctx, { claim, status: 'approved' });
      return goTo(PayrollStep, claim);
    }
    state.set(ctx, { claim, status: 'awaiting-manager' });
    return goTo(AwaitManager, claim);
  }
}

// dex:group group-id:manager group-label:"Manager decision"
// dex:explanation text:"Wait three days for a manager decision before escalating."
class AwaitManager implements Step<Claim> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()] }; }
  waitFor(): Wait { return Wait.anyOf(managerDecision.forOne(), Timer.byDuration(3 * 24 * 60 * 60 * 1000, 'manager-deadline')); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const current = state.get(ctx)!;
    // Admission and escalation share this lock. If admission committed first, it wins,
    // even if the timer was selected before this Execute acquired the lock.
    if (current.decision) {
      if (current.decision.approved) return goTo(PayrollStep, claim);
      return gracefulComplete();
    }
    if (ctx.hasTimerFired()) {
      state.set(ctx, { ...current, status: 'awaiting-finance-director' });
      return goTo(AwaitDirector, claim);
    }
    throw new Error('Manager decision was consumed without admission');
  }
}

// dex:group group-id:director group-label:"Finance director decision"
// dex:explanation text:"Wait without a deadline for the finance director."
class AwaitDirector implements Step<Claim> {
  getStepType() { return 'AwaitDirector'; }
  waitFor(): Wait { return Wait.until(directorDecision.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const [decision] = directorDecision.results(ctx);
    if (!decision) throw new Error('Missing director decision');
    if (decision.approved) return goTo(PayrollStep, claim);
    return gracefulComplete();
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Reimburse using a stable payroll reference and persist the payment number."
class PayrollStep implements Step<Claim> {
  constructor(private readonly payroll: Payroll) {}
  getStepType() { return 'PayrollStep'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 86400000, heartbeatTimeoutMs: 60000, executeRetry: { totalDurationMs: 86400000 }, executeFailure: { step: PayrollRecovery } }; }
  async execute(ctx: AsyncContext, claim: Claim): Promise<StepDecision> {
    const reference = `expense:${claim.claimNumber}`;
    for (;;) {
      if (ctx.cancellationSignal.aborted) throw new Error('Payment attempt cancelled');
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10000)]);
        const payroll = this.payroll;
        const payment = await payroll(claim, reference, signal);
        if (!payment.paymentNumber) throw new Error('Payroll returned no payment number');
        state.set(ctx, { ...state.get(ctx)!, status: 'paid', paymentNumber: payment.paymentNumber });
        return gracefulComplete();
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat(undefined);
        await delay(30000, undefined, { signal: ctx.cancellationSignal });
      }
    }
  }
}

// dex:group group-id:payment-recovery group-label:"Payment recovery"
// dex:explanation text:"Restart reimbursement after the attempt retry budget is exhausted."
class PayrollRecovery implements Step<Claim> {
  getStepType() { return 'PayrollRecovery'; }
  execute(_ctx: Context, claim: Claim): StepDecision { return goTo(PayrollStep, claim); }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly intake = new Intake();
  private readonly manager = new AwaitManager();
  private readonly director = new AwaitDirector();
  private readonly payment: PayrollStep;
  private readonly recovery = new PayrollRecovery();
  constructor(payroll: Payroll = fixedPayroll) { this.payment = new PayrollStep(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.intake).otherSteps(this.manager, this.director, this.payment, this.recovery); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [managerDecision, directorDecision] }; }
  submitDecision(ctx: Context, decision: Decision): RPCResult<{ accepted: boolean; reason?: string }> {
    const current = state.get(ctx);
    if (!current) return { output: { accepted: false, reason: 'Claim is not ready' } };
    const expected = current.status === 'awaiting-manager' ? 'manager' : current.status === 'awaiting-finance-director' ? 'finance-director' : undefined;
    if (decision.role !== expected) return { output: { accepted: false, reason: 'This role cannot decide the claim now' } };
    const authorized = decision.role === 'manager' ? current.claim.manager : financeDirector();
    if (decision.actor !== authorized) return { output: { accepted: false, reason: 'Actor is not the assigned decision maker' } };
    if (typeof decision.approved !== 'boolean' || (decision.comment !== undefined && typeof decision.comment !== 'string')) return { output: { accepted: false, reason: 'Invalid decision' } };
    state.set(ctx, { ...current, status: decision.approved ? 'approved' : 'rejected', decision });
    if (decision.role === 'manager') managerDecision.publish(ctx, decision);
    else directorDecision.publish(ctx, decision);
    return { output: { accepted: true } };
  }
}
// Fixed-result substitute for the employee directory.
function financeDirector(): string { return 'finance-director'; }
declareRPCMethod(ExpenseClaimFlow, 'submitDecision', { lockAttributes: [state.lock()] });

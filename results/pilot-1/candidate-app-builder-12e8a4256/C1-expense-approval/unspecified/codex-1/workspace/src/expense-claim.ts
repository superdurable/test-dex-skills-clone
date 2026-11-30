import { Attribute, StepList, Timer, Wait, StepMovement, declareRPCMethod, goTo, gracefulComplete, deadEnd, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
export interface Decision { actor: string; role: 'manager' | 'financeDirector'; outcome: 'approved' | 'rejected'; comment?: string }
export type ClaimStatus = 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid';
export const claim = new Attribute('claim', jsonCodec<Claim>());
export const status = new Attribute('status', stringCodec);
export const decision = new Attribute('decision', jsonCodec<Decision>());
export const paymentNumber = new Attribute('payment-number', stringCodec);
const THREE_DAYS = 3 * 24 * 60 * 60_000;

// Fixed stand-in for payroll. Real payroll must preserve reference-based idempotency.
export async function reimburse(_claim: Claim, reference: string, _signal: AbortSignal): Promise<string> {
  return `PAY-${reference}`;
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Route the submitted claim according to its amount."
class RouteClaim implements Step<Claim> {
  getStepType() { return 'RouteClaim'; }
  execute(_ctx: Context, input: Claim): StepDecision {
    if (input.amountCents <= 50_000) return goTo(PayClaim, undefined);
    return goTo(EscalateClaim, undefined);
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Move an undecided claim to the finance director after three days."
class EscalateClaim implements Step<void> {
  getStepType() { return 'EscalateClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [status.lock()] }; }
  waitFor(ctx: Context): Wait { return Wait.until(Timer.byDuration(Math.max(0, Math.ceil((ctx.flowStartedAt.getTime() + THREE_DAYS - Date.now()) / 1000) * 1000), 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    if (status.get(ctx) === 'awaiting_manager') status.set(ctx, 'awaiting_finance_director');
    return deadEnd();
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the approved claim using its stable payroll reference."
class PayClaim implements Step<void> {
  getStepType() { return 'PayClaim'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 86_400_000, heartbeatTimeoutMs: 60_000, executeRetry: { totalDurationMs: 604_800_000, maximumIntervalMs: 60_000 }, executeDurability: 'sync' }; }
  async execute(ctx: AsyncContext): Promise<StepDecision> {
    const input = claim.get(ctx)!;
    while (!ctx.cancellationSignal.aborted) {
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10_000)]);
        const number = await reimburse(input, `expense:${input.claimNumber}`, signal);
        paymentNumber.set(ctx, number);
        status.set(ctx, 'paid');
        return gracefulComplete();
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat(undefined);
        await delay(30_000, undefined, { signal: ctx.cancellationSignal });
      }
    }
    throw new Error('payment cancelled');
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly route = new RouteClaim();
  private readonly escalation = new EscalateClaim();
  private readonly pay = new PayClaim();
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps() { return StepList.startStep(this.route).otherSteps(this.escalation, this.pay); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [claim, status, decision, paymentNumber] }; }
  submitDecision(ctx: Context, input: Decision): RPCResult<{ accepted: boolean; reason?: string }> {
    const c = claim.get(ctx)!;
    let current = status.get(ctx);
    if (current === 'awaiting_manager' && Date.now() >= ctx.flowStartedAt.getTime() + THREE_DAYS) {
      status.set(ctx, 'awaiting_finance_director');
      current = 'awaiting_finance_director';
    }
    const eligible = (current === 'awaiting_manager' && input.role === 'manager' && input.actor === c.manager) ||
      (current === 'awaiting_finance_director' && input.role === 'financeDirector' && input.actor === c.financeDirector);
    if (!eligible) return { output: { accepted: false, reason: 'Decision not accepted: actor is not the current decision maker or a decision already exists.' } };
    decision.set(ctx, input);
    status.set(ctx, input.outcome);
    if (input.outcome === 'approved') return { output: { accepted: true }, cancelingSteps: [EscalateClaim], nextSteps: [StepMovement.of(PayClaim, undefined)] };
    return { output: { accepted: true }, cancelingSteps: [EscalateClaim] };
  }
}
declareRPCMethod(ExpenseClaimFlow, 'submitDecision', { lockAttributes: [status.lock()] });

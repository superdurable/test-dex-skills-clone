import { Attribute, Channel, Timer, Wait, StepList, jsonCodec, booleanCodec, declareRPCMethod, goTo, gracefulComplete, ExecuteFailure, type Flow, type Step, type Context, type AsyncContext, type StepDecision, type StepOptions, type PersistenceSchema, type RPCResult } from '@superdurable/dex';
import { setTimeout as sleep } from 'node:timers/promises';

export type Claim = { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string };
export type Decision = { actor: string; role: 'manager' | 'finance_director'; approved: boolean; comment?: string };
export type ClaimState = { claim: Claim; status: 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid'; decision?: Decision; paymentNumber?: string };
export const claimState = new Attribute('claim-state', jsonCodec<ClaimState>());
const managerDecision = new Channel('manager-decision', booleanCodec);
const directorDecision = new Channel('director-decision', booleanCodec);
const lock = [claimState.lock()];

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Initialize the claim and apply the automatic approval threshold."
class Initialize implements Step<Claim> {
  getStepType() { return 'Initialize'; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      claimState.set(ctx, {claim, status:'approved'});
      return goTo(Pay, claim);
    }
    claimState.set(ctx, {claim, status:'awaiting_manager'});
    return goTo(AwaitManager, claim);
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait three days for the manager or escalate to the finance director."
class AwaitManager implements Step<Claim> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return {executeLockAttributes: lock}; }
  waitFor() { return Wait.anyOf(managerDecision.forOne(), Timer.byDuration(3 * 24 * 60 * 60_000, 'manager-deadline')); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'approved') return goTo(Pay, claim);
    if (state.status === 'rejected') return gracefulComplete('rejected');
    if (ctx.hasTimerFired()) {
      claimState.set(ctx, {...state, status:'awaiting_finance_director'});
      return goTo(AwaitDirector, claim);
    }
    throw new Error('Manager decision was not recorded');
  }
}
// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait without a deadline for the finance director."
class AwaitDirector implements Step<Claim> {
  getStepType() { return 'AwaitDirector'; }
  waitFor() { return Wait.until(directorDecision.forOne()); }
  execute(ctx: Context, claim: Claim): StepDecision {
    const state = claimState.get(ctx)!;
    if (state.status === 'approved') return goTo(Pay, claim);
    if (state.status === 'rejected') return gracefulComplete('rejected');
    throw new Error('Director decision was not recorded');
  }
}
export type Payroll = (claim: Claim, reference: string, signal: AbortSignal) => Promise<string>;
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Retry an idempotent payroll payment until it succeeds."
class Pay implements Step<Claim> {
  constructor(private payroll: Payroll) {}
  getStepType() { return 'Pay'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 3600000, heartbeatTimeoutMs: 60000, executeDurability:'sync', executeRetry:{maximumAttempts:3, totalDurationMs:10800000}, executeFailure:ExecuteFailure.proceedTo(ResumePayment)}; }
  async execute(ctx: AsyncContext, claim: Claim): Promise<StepDecision> {
    for (;;) {
      if (ctx.cancellationSignal.aborted) throw new Error('Payment attempt canceled');
      try {
        const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10000)]);
        const payroll = this.payroll;
        const paymentNumber = await payroll(claim, `expense:${ctx.flowId}`, signal);
        claimState.set(ctx, {...claimState.get(ctx)!, status:'paid', paymentNumber});
        return gracefulComplete('paid');
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat('payroll unavailable or outcome unknown');
        await sleep(30000, undefined, {signal:ctx.cancellationSignal});
      }
    }
  }
}
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Resume payment after an interrupted or exhausted execution attempt."
class ResumePayment implements Step<Claim> {
  getStepType() { return 'ResumePayment'; }
  execute(_ctx: Context, claim: Claim): StepDecision { return goTo(Pay, claim); }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private init = new Initialize(); private manager = new AwaitManager(); private director = new AwaitDirector(); private pay: Pay; private resume = new ResumePayment();
  constructor(payroll: Payroll) { this.pay = new Pay(payroll); }
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps() { return StepList.startStep(this.init).otherSteps(this.manager, this.director, this.pay, this.resume); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[claimState], channels:[managerDecision, directorDecision]}; }
  decideClaim(ctx: Context, decision: Decision): RPCResult<boolean> {
    const state = claimState.get(ctx);
    if (!state || typeof decision.actor !== 'string' || typeof decision.approved !== 'boolean' || (decision.comment !== undefined && typeof decision.comment !== 'string')) return {output:false};
    const manager = decision.role === 'manager' && state.status === 'awaiting_manager' && decision.actor === state.claim.manager;
    const director = decision.role === 'finance_director' && state.status === 'awaiting_finance_director' && decision.actor === state.claim.financeDirector;
    if (!manager && !director) return {output:false};
    claimState.set(ctx, {...state, status:decision.approved ? 'approved':'rejected', decision});
    if (manager) managerDecision.publish(ctx, true);
    else directorDecision.publish(ctx, true);
    return {output:true};
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', {outputCodec:booleanCodec, lockAttributes:lock});

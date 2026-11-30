import { setTimeout as delay } from 'node:timers/promises';
import { Attribute, Channel, Context, type AsyncContext, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions, StepList, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec } from '@superdurable/dex';

export interface Claim { claimNumber: string; employee: string; manager: string; financeDirector: string; amountCents: number; description: string }
type Status = 'awaiting_manager' | 'awaiting_finance_director' | 'approved' | 'rejected' | 'paid';
type Decision = { actor: string; source: 'manager' | 'finance_director'; approved: boolean; comment?: string };
export interface ClaimState { claim: Claim; status: Status; decision?: Decision | {source: 'automatic'; approved: true}; paymentNumber?: string }
export interface DecisionInput extends Decision {}
const state = new Attribute<ClaimState>('claim-state', jsonCodec<ClaimState>());
const managerDecision = new Channel<Decision>('manager-decision', jsonCodec<Decision>());
const directorDecision = new Channel<Decision>('director-decision', jsonCodec<Decision>());
const lock = [state.lock()];

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Apply the automatic approval threshold and open the appropriate next step."
class AssessClaim implements Step<Claim> {
  getStepType() { return 'AssessClaim'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: lock }; }
  execute(ctx: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= 50000) {
      state.set(ctx, {claim, status:'approved', decision:{source:'automatic', approved:true}});
      return goTo(ReimburseClaim, undefined);
    }
    state.set(ctx, {claim, status:'awaiting_manager'});
    return goTo(AwaitManager, undefined);
  }
}
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait three days for the manager and then transfer the decision to finance."
class AwaitManager implements Step<void> {
  getStepType() { return 'AwaitManager'; }
  getStepOptions(): StepOptions { return {executeLockAttributes: lock}; }
  waitFor(): Wait { return Wait.anyOf(managerDecision.forOne(), Timer.byDuration(3 * 24 * 60 * 60 * 1000, 'manager-deadline')); }
  execute(ctx: Context): StepDecision {
    const s = state.get(ctx)!;
    if (s.status === 'approved') return goTo(ReimburseClaim, undefined);
    if (s.status === 'rejected') return gracefulComplete();
    if (ctx.hasTimerFired()) { state.set(ctx, {...s, status:'awaiting_finance_director'}); return goTo(AwaitFinanceDirector, undefined); }
    throw new Error('Manager wait ended without a decision or timer');
  }
}
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait without a deadline for the finance director decision."
class AwaitFinanceDirector implements Step<void> {
  getStepType() { return 'AwaitFinanceDirector'; }
  waitFor(): Wait { return Wait.anyOf(directorDecision.forOne()); }
  execute(ctx: Context): StepDecision {
    const s = state.get(ctx)!;
    if (s.status === 'approved') return goTo(ReimburseClaim, undefined);
    return gracefulComplete();
  }
}
// Fixed external-service replacement. A real implementation must honor the same idempotency reference.
async function payrollPay(_claim: Claim, reference: string, _signal: AbortSignal): Promise<string> { return `PAY-${reference}`; }
// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Retry the idempotent payroll request until the payment number is known."
class ReimburseClaim implements Step<void> {
  getStepType() { return 'ReimburseClaim'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 24*60*60*1000, heartbeatTimeoutMs: 60000, executeRetry:{totalDurationMs: 365*24*60*60*1000}, executeDurability:'sync'}; }
  async execute(ctx: AsyncContext): Promise<StepDecision> {
    const s = state.get(ctx)!;
    const reference = `expense:${s.claim.claimNumber}`;
    for (;;) {
      if (ctx.cancellationSignal.aborted) throw new Error('Payment attempt canceled');
      try {
        const paymentNumber = await payrollPay(s.claim, reference, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10000)]));
        state.set(ctx, {...s, status:'paid', paymentNumber});
        return gracefulComplete();
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw error;
        await ctx.recordHeartbeat('waiting for payroll');
        await delay(30000, undefined, {signal: ctx.cancellationSignal});
      }
    }
  }
}
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly assess = new AssessClaim(); private readonly manager = new AwaitManager(); private readonly director = new AwaitFinanceDirector(); private readonly reimburse = new ReimburseClaim();
  getFlowType() { return 'ExpenseClaimFlow'; }
  getSteps(): StepList<Claim> { return StepList.startStep(this.assess).otherSteps(this.manager, this.director, this.reimburse); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[state], channels:[managerDecision,directorDecision]}; }
  decideClaim(ctx: Context, d: DecisionInput): RPCResult<{accepted:boolean; reason?:string}> {
    const s = state.get(ctx);
    if (!s) return {output:{accepted:false, reason:'Claim is still being initialized'}};
    const authorized = d.source === 'manager' ? s.status === 'awaiting_manager' && d.actor === s.claim.manager : d.source === 'finance_director' && s.status === 'awaiting_finance_director' && d.actor === s.claim.financeDirector;
    if (!authorized) return {output:{accepted:false,reason:'Decision is no longer available to this actor'}};
    state.set(ctx, {...s, status:d.approved?'approved':'rejected', decision:d});
    if (d.source === 'manager') managerDecision.publish(ctx,d); else directorDecision.publish(ctx,d);
    return {output:{accepted:true}};
  }
}
declareRPCMethod(ExpenseClaimFlow, 'decideClaim', {lockAttributes:lock, isTransactional:true});
export {state as claimState};

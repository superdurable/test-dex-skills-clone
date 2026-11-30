import { Attribute, Channel, Stream, StepList, ExecuteFailure, Wait, goTo, gracefulComplete, jsonCodec, stringCodec, declareRPCMethod, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions, type Client } from '@superdurable/dex';
import { setTimeout as sleep } from 'node:timers/promises';
import * as services from './services.js';

export interface Application { applicationNumber: string; traveler: string; documents: string[] }
export type Check = 'received' | 'in review' | 'approved' | 'refused';
export const application = new Attribute<Application>('application', jsonCodec<Application>());
export const status = new Attribute('status', stringCodec);
export const check = new Attribute('check', stringCodec);
export const caseNumber = new Attribute('case-number', stringCodec);
export const pickupSlot = new Attribute('pickup-slot', stringCodec);
const slots = new Channel('pickup-slots', stringCodec);
export const changes = new Stream('check-changes', stringCodec, 1024 * 1024);
const DAY = 24 * 60 * 60_000;
export const timeoutOptions = { methodTimeoutMs: 30_000, retry: { maximumAttempts: 5 } };
export interface ClientHolder { client?: Client; flow?: VisaFlow }

// dex:group group-id:submit group-label:"Submit"
// dex:explanation text:"Submit the application using its stable portal reference."
class Submit implements Step<Application> {
  getStepType() { return 'Submit'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 15_000, executeRetry: { maximumAttempts: 5 }, executeFailure: ExecuteFailure.proceedTo(SubmissionFailed), executeDurability: 'sync' }; }
  async execute(ctx: AsyncContext, input: Application): Promise<StepDecision> {
    application.set(ctx, input);
    const number = await services.submit(input, ctx.flowId, AbortSignal.timeout(10_000));
    caseNumber.set(ctx, number); status.set(ctx, 'security check');
    return goTo(CheckSecurity, number);
  }
}
// dex:group group-id:submit group-label:"Submit"
// dex:explanation text:"Record and notify staff of exhausted submission attempts."
class SubmissionFailed implements Step<Application> {
  getStepType() { return 'SubmissionFailed'; }
  async execute(ctx: AsyncContext, input: Application): Promise<StepDecision> {
    application.set(ctx, input); status.set(ctx, 'submission failed');
    await services.notifyStaff(ctx.flowId, 'submission failed', AbortSignal.timeout(10_000));
    return gracefulComplete('submission failed');
  }
}
// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Poll the portal and publish changes until the check finishes."
class CheckSecurity implements Step<string> {
  readonly inputCodec = stringCodec;
  constructor(private readonly holder: ClientHolder) {}
  getStepType() { return 'CheckSecurity'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 3 * DAY, heartbeatTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5, totalDurationMs: 3 * DAY }, executeFailure: ExecuteFailure.proceedTo(CheckOverdue) }; }
  async execute(ctx: AsyncContext, number: string): Promise<StepDecision> {
    let last = ctx.getLastHeartbeatValue<string>();
    while (!ctx.cancellationSignal.aborted) {
      const current = await services.lookup(number, AbortSignal.timeout(10_000));
      if (current !== last) {
        if (!this.holder.client || !this.holder.flow) throw new Error('Client not initialized');
        await this.holder.client.invokeRPC(this.holder.flow.recordCheckStatus, ctx.flowId, current);
        changes.write(ctx, current);
        last = current;
      }
      await ctx.recordHeartbeat(last);
      if (current === 'approved') return goTo(AwaitPickup, undefined);
      if (current === 'refused') return goTo(RecordRefusal, undefined);
      await sleep(30_000, undefined, { signal: ctx.cancellationSignal });
    }
    throw new Error('Polling cancelled');
  }
}
// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Record and notify staff when the check wait is exhausted."
class CheckOverdue implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return 'CheckOverdue'; }
  async execute(ctx: AsyncContext): Promise<StepDecision> {
    status.set(ctx, 'check overdue');
    await services.notifyStaff(ctx.flowId, 'check overdue', AbortSignal.timeout(10_000));
    return gracefulComplete('check overdue');
  }
}
// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Record a refused security check."
class RecordRefusal implements Step<void> {
  getStepType() { return 'RecordRefusal'; }
  execute(ctx: Context): StepDecision { status.set(ctx, 'refused'); return gracefulComplete('refused'); }
}
// dex:group group-id:pickup group-label:"Pickup"
// dex:explanation text:"Wait for the traveler to choose a pickup slot."
class AwaitPickup implements Step<void> {
  getStepType() { return 'AwaitPickup'; }
  waitFor() { return Wait.until(slots.forOne()); }
  execute(ctx: Context): StepDecision {
    const [slot] = slots.results(ctx); pickupSlot.set(ctx, slot); status.set(ctx, 'finished');
    return gracefulComplete('finished');
  }
}
export class VisaFlow implements Flow<Application> {
  private readonly submit = new Submit(); private readonly failed = new SubmissionFailed();
  private readonly security: CheckSecurity; private readonly overdue = new CheckOverdue();
  private readonly refusal = new RecordRefusal(); private readonly pickup = new AwaitPickup();
  constructor(holder: ClientHolder) { this.security = new CheckSecurity(holder); }
  getFlowType() { return 'VisaFlow'; }
  getSteps() { return StepList.startStep(this.submit).otherSteps(this.failed, this.security, this.overdue, this.refusal, this.pickup); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [application, status, check, caseNumber, pickupSlot], channels: [slots], streams: [changes] }; }
  recordCheckStatus(ctx: Context, value: string): void { check.set(ctx, value); if (value === 'approved') status.set(ctx, 'awaiting pickup'); }
  choosePickupSlot(ctx: Context, slot: string): void { if (!slot.trim()) throw new Error('Slot is required'); if (check.get(ctx) !== 'approved') throw new Error('Security check is not approved'); slots.publish(ctx, slot); }
  async handleTimeout(ctx: AsyncContext): Promise<StepDecision> {
    await services.withdraw(ctx.flowId, AbortSignal.timeout(10_000));
    await services.notifyTraveler(ctx.flowId, AbortSignal.timeout(10_000));
    status.set(ctx, 'expired'); return gracefulComplete('expired');
  }
}
declareRPCMethod(VisaFlow, 'recordCheckStatus', { inputCodec: stringCodec });
declareRPCMethod(VisaFlow, 'choosePickupSlot', { inputCodec: stringCodec });

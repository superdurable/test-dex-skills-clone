import { setTimeout as sleep } from 'node:timers/promises';
import { Attribute, Channel, Stream, StepList, StepMovement, Timer, Wait, ExecuteFailure, declareRPCMethod, deadEnd, goTo, goToMany, gracefulComplete, withCancelingSteps, jsonCodec, stringCodec, voidCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions, type Client } from '@superdurable/dex';

export interface Application { applicationNumber: string; traveler: string; documents: string[] }
type Check = 'received' | 'in review' | 'approved' | 'refused';
type Snapshot = { application: Application; status: string; caseNumber?: string; checkStatus?: Check; pickupSlot?: string };
const data = new Attribute('application', jsonCodec<Snapshot>());
export const changes = new Stream('check-status-changes', jsonCodec<Check>(), 1 << 20);
const pickup = new Channel('pickup-slot', stringCodec);
const checkDone = new Channel('check-finished', jsonCodec<Check>());
const appCodec = jsonCodec<Application>();
const save = (c: Context, patch: Partial<Snapshot>) => data.set(c, { ...data.get(c)!, ...patch });

// Fixed external service implementations. The reference is the idempotency key.
const portal = {
  async submit(reference: string, _application: Application): Promise<string> { return `case-${reference}`; },
  async status(_caseNumber: string): Promise<Check> { return 'approved'; },
  async withdraw(_reference: string, _caseNumber?: string): Promise<void> {},
};
const notifyStaff = async (_reference: string, _reason: string): Promise<void> => {};
const notifyTraveler = async (_reference: string, _reason: string): Promise<void> => {};
const holder: { client?: Client; flow?: VisaApplicationFlow } = {};

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application using its stable reference."
class SubmitApplication implements Step<Application> {
  readonly inputCodec = appCodec;
  getStepType() { return 'SubmitApplication'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 10000, executeRetry: { maximumAttempts: 5, totalDurationMs: 120000 }, executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailure) }; }
  async execute(c: AsyncContext, application: Application): Promise<StepDecision> {
    const caseNumber = await portal.submit(application.applicationNumber, application);
    data.set(c, { application, status: 'security check', caseNumber });
    return goToMany(StepMovement.of(PollSecurityCheck, caseNumber), StepMovement.of(AwaitSecurityCheck, undefined));
  }
}
// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record and report exhausted submission attempts."
class RecordSubmissionFailure implements Step<Application> {
  readonly inputCodec = appCodec;
  getStepType() { return 'RecordSubmissionFailure'; }
  async execute(c: AsyncContext, application: Application): Promise<StepDecision> {
    await notifyStaff(application.applicationNumber, 'submission failed');
    data.set(c, { application, status: 'submission failed' });
    return gracefulComplete('submission failed');
  }
}
// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Poll the portal and publish each observed status."
class PollSecurityCheck implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return 'PollSecurityCheck'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 4 * 24 * 60 * 60_000, heartbeatTimeoutMs: 60000, executeRetry: { maximumAttempts: 5, totalDurationMs: 4 * 24 * 60 * 60_000 } }; }
  async execute(c: AsyncContext, caseNumber: string): Promise<StepDecision> {
    let last = c.getLastHeartbeatValue<Check>();
    while (!c.cancellationSignal.aborted) {
      const status = await portal.status(caseNumber);
      if (status !== last) {
        await holder.client!.invokeRPC(holder.flow!.recordCheckStatus, c.flowId, status);
        changes.write(c, status);
        last = status;
      }
      await c.recordHeartbeat(last);
      if (status === 'approved' || status === 'refused') {
        return deadEnd();
      }
      await sleep  (30000, undefined, { signal: c.cancellationSignal });
    }
    throw new Error('poll canceled');
  }
}
// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Race the check result against the three-day deadline."
class AwaitSecurityCheck implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'AwaitSecurityCheck'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [data.lock()] }; }
  waitFor(): Wait { return Wait.anyOf(Timer.byDuration(3 * 24 * 60 * 60_000, 'security-deadline'), checkDone.forOne()); }
  execute(c: Context): StepDecision {
    if (c.hasTimerFired()) {
      const status = data.get(c)?.checkStatus;
      if (status === 'approved') { save(c, { status: 'awaiting pickup' }); return withCancelingSteps(goTo(AwaitPickup, undefined), PollSecurityCheck); }
      if (status === 'refused') { save(c, { status: 'refused' }); return withCancelingSteps(gracefulComplete('refused'), PollSecurityCheck); }
      save(c, { status: 'check overdue' });
      return withCancelingSteps(goTo(RecordCheckOverdue, undefined), PollSecurityCheck);
    }
    const [result] = checkDone.results(c);
    if (result === 'refused') { save(c, { status: 'refused' }); return withCancelingSteps(gracefulComplete('refused'), PollSecurityCheck); }
    save(c, { status: 'awaiting pickup' });
    return withCancelingSteps(goTo(AwaitPickup, undefined), PollSecurityCheck);
  }
}
// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Record and report an overdue security check."
class RecordCheckOverdue implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'RecordCheckOverdue'; }
  async execute(c: AsyncContext): Promise<StepDecision> {
    const state = data.get(c)!;
    await notifyStaff(state.application.applicationNumber, 'check overdue');
    save(c, { status: 'check overdue' });
    return gracefulComplete('check overdue');
  }
}
// dex:group group-id:pickup group-label:"Pickup"
// dex:explanation text:"Wait for the traveler to select a pickup slot."
class AwaitPickup implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'AwaitPickup'; }
  waitFor(): Wait { return Wait.until(pickup.forOne()); }
  execute(c: Context): StepDecision {
    const [slot] = pickup.results(c);
    save(c, { status: 'completed', pickupSlot: slot });
    return gracefulComplete('completed');
  }
}
// dex:group group-id:expiry group-label:"Expiry"
// dex:explanation text:"Withdraw the case and notify the traveler after expiry."
class ExpireApplication implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'ExpireApplication'; }
  async execute(c: AsyncContext): Promise<StepDecision> {
    const state = data.get(c)!;
    await portal.withdraw(state.application.applicationNumber, state.caseNumber);
    await notifyTraveler(state.application.applicationNumber, 'expired');
    save(c, { status: 'expired' });
    return gracefulComplete('expired');
  }
}
export class VisaApplicationFlow implements Flow<Application> {
  private readonly submit = new SubmitApplication();
  private readonly failed = new RecordSubmissionFailure();
  private readonly poll = new PollSecurityCheck();
  private readonly check = new AwaitSecurityCheck();
  private readonly overdue = new RecordCheckOverdue();
  private readonly pickup = new AwaitPickup();
  private readonly expiry = new ExpireApplication();
  getFlowType() { return 'VisaApplicationFlow'; }
  getSteps() { return StepList.startStep(this.submit).otherSteps(this.failed, this.poll, this.check, this.overdue, this.pickup, this.expiry); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [data], channels: [pickup, checkDone], streams: [changes] }; }
  handleTimeout(): StepDecision { return withCancelingSteps(goTo(ExpireApplication, undefined), SubmitApplication, PollSecurityCheck, AwaitSecurityCheck, RecordCheckOverdue, AwaitPickup, RecordSubmissionFailure); }
  recordCheckStatus(c: Context, status: Check): void {
    const state = data.get(c)!;
    if (state.status !== 'security check') throw new Error('security check is no longer active');
    if (state.checkStatus === status) return;
    save(c, { checkStatus: status });
    if (status === 'approved' || status === 'refused') checkDone.publish(c, status);
  }
  selectPickupSlot(c: Context, slot: string): RPCResult<boolean> {
    if (!slot.trim() || data.get(c)?.status !== 'awaiting pickup') return { output: false };
    save(c, { status: 'pickup selected' });
    pickup.publish(c, slot);
    return { output: true };
  }
}
declareRPCMethod(VisaApplicationFlow, 'recordCheckStatus', { inputCodec: jsonCodec<Check>(), lockAttributes: [data.lock()] });
declareRPCMethod(VisaApplicationFlow, 'selectPickupSlot', { inputCodec: stringCodec, lockAttributes: [data.lock()] });
export { data, holder };

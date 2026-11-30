import { Attribute, Channel, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowTimeoutPolicy, IdReusePolicy, InitialAttribute, StepList, StopType, Wait, forceComplete, goTo, gracefulComplete, jsonCodec, rpc, stringCodec, type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

export const VISIT_TIMEOUT_MS = 21 * 24 * 60 * 60 * 1000;
export interface Application { applicationNumber: string; applicant: string; animal: string; visitNumber: string }
export interface Visit { visitNumber: string; applicant: string; animal: string; applicationNumber?: string }
export type Result = 'pass' | 'fail';
export const applicationData = new Attribute('applicationData', jsonCodec<Application>());
export const applicationStatus = new Attribute('applicationStatus', stringCodec);
export const stoppedVisit = new Attribute('stoppedVisit', stringCodec);
export const visitData = new Attribute('visitData', jsonCodec<Visit>());
export const visitStatus = new Attribute('visitStatus', stringCodec);
const withdrawal = new Channel('withdrawal', stringCodec);
const visitFinished = new Channel('visitFinished', stringCodec);
const decision = new Channel('decision', stringCodec);
const visitCodec = jsonCodec<Visit>();
const appCodec = jsonCodec<Application>();
export const visitId = (number: string) => `visit-${Buffer.from(number).toString("base64url")}`;
export const applicationId = (number: string) => `application-${Buffer.from(number).toString("base64url")}`;
export const visitOptions = (v: Visit) => ({ timeoutMs: VISIT_TIMEOUT_MS, timeoutPolicy: FlowTimeoutPolicy.HANDLER, idReusePolicy: IdReusePolicy.DISALLOW, requestId: `visit-start:${JSON.stringify(v)}`, ignoreAlreadyStarted: true, attributes: [InitialAttribute.of(visitData, v), InitialAttribute.of(visitStatus, "in progress")] });

// Replace this fixed function with an idempotent visit service integration.
async function askVisitService(_visit: Visit): Promise<Result> { return 'pass'; }

type Dependencies = { client: Client; application: AdoptionApplicationFlow; visit: HomeVisitFlow };
let deps: Dependencies;
export function wire(value: Dependencies) { deps = value; }
async function report(v: Visit, result: Result) {
  if (!v.applicationNumber) return;
  try { await deps.client.invokeRPC(deps.application.reportVisit, applicationId(v.applicationNumber), result); }
  catch (e) { if (!(e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError)) throw e; }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Ask the visit service and report its result."
class ConductHomeVisit implements Step<Visit> {
  readonly inputCodec = visitCodec;
  getStepType() { return 'ConductHomeVisit'; }
  async execute(ctx: Context, v: Visit): Promise<StepDecision> {
    visitData.set(ctx, v); visitStatus.set(ctx, 'in progress');
    const result = await askVisitService(v);
    await report(v, result);
    visitStatus.set(ctx, result);
    return gracefulComplete(result);
  }
}
export class HomeVisitFlow implements Flow<Visit> {
  private readonly conduct = new ConductHomeVisit();
  getFlowType() { return 'HomeVisitFlow'; }
  getSteps() { return StepList.startStep(this.conduct); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [visitData, visitStatus] }; }
  async handleTimeout(ctx: AsyncContext): Promise<StepDecision> {
    const v = visitData.get(ctx);
    if (v) await report(v, 'fail');
    visitStatus.set(ctx, 'timed out');
    return forceComplete('timed out');
  }
}

// dex:group group-id:application group-label:"Application"
// dex:explanation text:"Record the application and start its independently tracked visit."
class ArrangeHomeVisit implements Step<Application> {
  readonly inputCodec = appCodec;
  getStepType() { return 'ArrangeHomeVisit'; }
  async execute(ctx: Context, a: Application): Promise<StepDecision> {
    applicationData.set(ctx, a); applicationStatus.set(ctx, 'home visit');
    const v: Visit = { visitNumber: a.visitNumber, applicant: a.applicant, animal: a.animal, applicationNumber: a.applicationNumber };
    await deps.client.startFlow(deps.visit, visitId(v.visitNumber), v, visitOptions(v));
    return goTo(AwaitHomeVisit, a);
  }
}
async function stopVisit(a: Application) {
  try { await deps.client.stopFlow(visitId(a.visitNumber), { type: StopType.CANCEL, reason: 'application withdrawn' }); return true; }
  catch (e) { if (!(e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError)) throw e; return false; }
}
// dex:group group-id:application group-label:"Application"
// dex:explanation text:"Wait for a withdrawal or the visit result."
class AwaitHomeVisit implements Step<Application> {
  readonly inputCodec = appCodec;
  getStepType() { return 'AwaitHomeVisit'; }
  waitFor() { return Wait.anyOf(withdrawal.forOne(), visitFinished.forOne()); }
  async execute(ctx: Context, a: Application): Promise<StepDecision> {
    if (withdrawal.results(ctx).length) {
      if (await stopVisit(a)) stoppedVisit.set(ctx, a.visitNumber); applicationStatus.set(ctx, 'withdrawn');
      return gracefulComplete('withdrawn');
    }
    if (visitFinished.results(ctx)[0] === 'fail') { applicationStatus.set(ctx, 'declined'); return gracefulComplete('declined'); }
    applicationStatus.set(ctx, 'awaiting counselor');
    return goTo(AwaitCounselorDecision, a);
  }
}
// dex:group group-id:application group-label:"Application"
// dex:explanation text:"Wait for withdrawal or the counselor decision."
class AwaitCounselorDecision implements Step<Application> {
  readonly inputCodec = appCodec;
  getStepType() { return 'AwaitCounselorDecision'; }
  waitFor() { return Wait.anyOf(withdrawal.forOne(), decision.forOne()); }
  execute(ctx: Context, _a: Application): StepDecision {
    if (withdrawal.results(ctx).length) { applicationStatus.set(ctx, 'withdrawn'); return gracefulComplete('withdrawn'); }
    const outcome = decision.results(ctx)[0] === 'approve' ? 'approved' : 'declined';
    applicationStatus.set(ctx, outcome); return gracefulComplete(outcome);
  }
}
export class AdoptionApplicationFlow implements Flow<Application> {
  private readonly arrange = new ArrangeHomeVisit();
  private readonly visit = new AwaitHomeVisit();
  private readonly counselor = new AwaitCounselorDecision();
  getFlowType() { return 'AdoptionApplicationFlow'; }
  getSteps() { return StepList.startStep(this.arrange).otherSteps(this.visit, this.counselor); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [applicationData, applicationStatus, stoppedVisit], channels: [withdrawal, visitFinished, decision] }; }
  @rpc({inputCodec: stringCodec}) withdrawApplication(ctx: Context, reason: string): void { withdrawal.publish(ctx, reason); }
  @rpc({inputCodec: stringCodec}) reportVisit(ctx: Context, result: string): void { if (result !== 'pass' && result !== 'fail') throw new Error('invalid visit result'); visitFinished.publish(ctx, result); }
  @rpc({inputCodec: stringCodec}) decideApplication(ctx: Context, result: string): void { if (result !== 'approve' && result !== 'decline') throw new Error('invalid decision'); if (applicationStatus.get(ctx) !== 'awaiting counselor') throw new Error('application is not awaiting a counselor'); decision.publish(ctx, result); }
}

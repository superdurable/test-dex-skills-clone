import { Attribute, Channel, jsonCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type Wait, type RPCResult, StepList, StepMovement, declareRPCMethod, goTo, gracefulComplete, forceCompleteIfChannelsEmpty, Wait as WaitCondition, stringCodec, FlowNotActiveOrNotFoundError, FlowClosingError, StopType } from '@superdurable/dex';
import { visitId, type ApplicationInput, type Decision, type VisitResult } from './model.js';
import { startVisit, type Dependencies } from './visit.js';
export const appState = new Attribute('application-state', jsonCodec<import('./model.js').ApplicationState>());
export const withdrawals = new Channel('withdrawals', stringCodec);
export const decisions = new Channel('decisions', stringCodec);
export const visitResults = new Channel('visit-results', stringCodec);
// dex:group group-id:application group-label:"Adoption application"
// dex:explanation text:"Start the independently managed home visit."
class StartVisit implements Step<ApplicationInput> {
  constructor(private deps: Dependencies) {}
  getStepType() { return 'StartVisit'; }
  async execute(ctx: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    await startVisit(this.deps, { visitNumber: input.visitNumber, applicationNumber: input.applicationNumber });
    appState.set(ctx, { ...input, status: 'home_visit' });
    return goTo(AwaitApplicationEvent, input);
  }
}
// dex:group group-id:application group-label:"Adoption application"
// dex:explanation text:"Apply withdrawal, visit results, and counselor decisions."
class AwaitApplicationEvent implements Step<ApplicationInput> {
  getStepType() { return 'AwaitApplicationEvent'; }
  waitFor(): Wait { return WaitCondition.anyOf(withdrawals.forOne(), visitResults.forOne(), decisions.forOne()); }
  execute(ctx: Context, input: ApplicationInput): StepDecision {
    const state = appState.get(ctx)!;
    if (withdrawals.results(ctx).length) { appState.set(ctx, { ...state, status: 'withdrawing' }); return goTo(StopVisit, input); }
    const [visit] = visitResults.results(ctx);
    const [decision] = decisions.results(ctx);
    if (visit === 'pass' && state.status === 'home_visit') { appState.set(ctx, { ...state, status: 'counselor_review' }); return goTo(AwaitApplicationEvent, input); }
    const outcome = visit === 'fail' && state.status === 'home_visit' ? 'declined' : state.status === 'counselor_review' && (decision === 'approved' || decision === 'declined') ? decision : undefined;
    if (outcome) {
      appState.set(ctx, { ...state, status: outcome });
      return forceCompleteIfChannelsEmpty(outcome, StepMovement.of(AwaitApplicationEvent, input), withdrawals);
    }
    return goTo(AwaitApplicationEvent, input);
  }
}
// dex:group group-id:application group-label:"Adoption application"
// dex:explanation text:"Stop the visit before recording the withdrawal as complete."
class StopVisit implements Step<ApplicationInput> {
  constructor(private deps: Dependencies) {}
  getStepType() { return 'StopVisit'; }
  async execute(ctx: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    try { await this.deps.client!.stopFlow(visitId(input.visitNumber), { type: StopType.TERMINATE }); }
    catch (e) { if (!(e instanceof FlowNotActiveOrNotFoundError) && !(e instanceof FlowClosingError)) throw e; }
    const result = await this.deps.client!.waitForFlow(visitId(input.visitNumber), 30_000);
    const stopped = result.status === 'terminated' || result.status === 'cancelled';
    appState.set(ctx, { ...appState.get(ctx)!, status: 'withdrawn', ...(stopped ? { stoppedVisitNumber: input.visitNumber } : {}) });
    return gracefulComplete('withdrawn');
  }
}
export class AdoptionFlow implements Flow<ApplicationInput> {
  private start: StartVisit; private awaitEvent = new AwaitApplicationEvent(); private stop: StopVisit;
  constructor(deps: Dependencies) { this.start = new StartVisit(deps); this.stop = new StopVisit(deps); }
  getFlowType() { return 'AdoptionFlow'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(this.awaitEvent, this.stop); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [appState], channels: [withdrawals, decisions, visitResults] }; }
  withdrawApplication(ctx: Context): void { withdrawals.publish(ctx, 'withdraw'); }
  decideApplication(ctx: Context, decision: Decision): void { if (decision !== 'approved' && decision !== 'declined') throw new TypeError('invalid decision'); if (appState.get(ctx)?.status !== 'counselor_review') throw new Error('Application is not awaiting a counselor decision'); decisions.publish(ctx, decision); }
  recordVisitResult(ctx: Context, result: VisitResult): void { if (result !== 'pass' && result !== 'fail') throw new TypeError('invalid visit result'); visitResults.publish(ctx, result); }
}
declareRPCMethod(AdoptionFlow, 'withdrawApplication', {});
declareRPCMethod(AdoptionFlow, 'decideApplication', { inputCodec: stringCodec });
declareRPCMethod(AdoptionFlow, 'recordVisitResult', { inputCodec: stringCodec });

import { Attribute, Channel, jsonCodec, stringCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type Wait, StepList, declareRPCMethod, goTo, gracefulComplete, Wait as WaitCondition, FlowTimeoutPolicy, IdReusePolicy, InitialAttribute, type Client, FlowNotActiveOrNotFoundError, FlowClosingError } from '@superdurable/dex';
import { appId, visitId, type VisitInput, type VisitResult } from './model.js';
import type { AdoptionFlow } from './adoption.js';
export const visitInput = new Attribute('visit-input', jsonCodec<VisitInput>());
export const visitState = new Attribute('visit-state', stringCodec);
export const checks = new Channel('checks', stringCodec);
export type Dependencies = { client?: Client; adoption?: AdoptionFlow; visit?: HomeVisitFlow; visitService?: (visitNumber: string) => Promise<VisitResult> };
// A replacement for a visit service. It can be changed to return 'fail' for a demo.
export async function askVisitService(_visitNumber: string): Promise<VisitResult> { return 'pass'; }
export const visitStartOptions = (input: VisitInput) => ({ requestId: `visit-start:${JSON.stringify(input)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, timeoutMs: 21 * 24 * 60 * 60_000, timeoutPolicy: FlowTimeoutPolicy.HANDLER, attributes: [InitialAttribute.of(visitInput, input), InitialAttribute.of(visitState, 'waiting')] });
async function notify(deps: Dependencies, input: VisitInput, result: VisitResult): Promise<void> {
  if (!input.applicationNumber) return;
  try { await deps.client!.invokeRPC(deps.adoption!.recordVisitResult, appId(input.applicationNumber), result); }
  catch (e) { if (!(e instanceof FlowNotActiveOrNotFoundError) && !(e instanceof FlowClosingError)) throw e; }
}
// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Wait for the visit team to request a service result."
class AwaitVisit implements Step<VisitInput> {
  constructor(private deps: Dependencies) {}
  getStepType() { return 'AwaitVisit'; }
  waitFor(): Wait { return WaitCondition.allOf(checks.forOne()); }
  async execute(ctx: AsyncContext, input: VisitInput): Promise<StepDecision> {
    const result = this.deps.visitService ? await this.deps.visitService(input.visitNumber) : await askVisitService(input.visitNumber);
    await notify(this.deps, input, result);
    visitState.set(ctx, result);
    return gracefulComplete(result);
  }
}
export class HomeVisitFlow implements Flow<VisitInput> {
  private step: AwaitVisit;
  constructor(private deps: Dependencies) { this.step = new AwaitVisit(deps); }
  getFlowType() { return 'HomeVisitFlow'; }
  getSteps() { return StepList.startStep(this.step); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [visitInput, visitState], channels: [checks] }; }
  requestVisitResult(ctx: Context): void { checks.publish(ctx, 'check'); }
  async handleTimeout(ctx: AsyncContext): Promise<StepDecision> {
    const input = visitInput.get(ctx)!;
    await notify(this.deps, input, 'fail');
    visitState.set(ctx, 'timed_out');
    return gracefulComplete('timed_out');
  }
}
declareRPCMethod(HomeVisitFlow, 'requestVisitResult', {});
export async function startVisit(deps: Dependencies, input: VisitInput): Promise<void> { await deps.client!.startFlow(deps.visit!, visitId(input.visitNumber), input, visitStartOptions(input)); }

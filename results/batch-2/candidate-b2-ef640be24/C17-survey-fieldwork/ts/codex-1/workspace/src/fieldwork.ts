import { Attribute, Flow, Step, StepList, Context, AsyncContext, StepDecision, PersistenceSchema, StepMovement, RPCResult, declareRPCMethod, gracefulComplete, jsonCodec, booleanCodec } from '@superdurable/dex';

export interface FieldworkInput { fieldworkNumber: string; panel: string; questionnaire: string }
export type Outcome = { fieldworkNumber: string; panel: string; status: 'completed' | 'failed' | 'stopped'; count?: number };
export const fieldworkInput = new Attribute<FieldworkInput>('fieldwork-input', jsonCodec<FieldworkInput>());
export const fieldworkResult = new Attribute<Outcome>('fieldwork-result', jsonCodec<Outcome>());

// This stub completes immediately. A real panel implementation must cancel payments on stop.
async function getPanelCount(_input: FieldworkInput): Promise<number> { return 42; }

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service for the response count."
class Collect implements Step<FieldworkInput> {
  getStepType() { return 'Collect'; }
  getStepOptions() { return {executeLockAttributes:[fieldworkResult.lock()]}; }
  async execute(ctx: Context, input: FieldworkInput): Promise<StepDecision> {
    try {
      const count = await getPanelCount(input);
      fieldworkResult.set(ctx, {fieldworkNumber: input.fieldworkNumber, panel: input.panel, status:'completed', count});
    } catch {
      fieldworkResult.set(ctx, {fieldworkNumber: input.fieldworkNumber, panel: input.panel, status:'failed'});
    }
    return gracefulComplete();
  }
}
// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Record the stopped fieldwork outcome."
class Stop implements Step<FieldworkInput> {
  getStepType() { return 'Stop'; }
  execute(ctx: Context, input: FieldworkInput): StepDecision {
    fieldworkResult.set(ctx, {fieldworkNumber:input.fieldworkNumber,panel:input.panel,status:'stopped'});
    return gracefulComplete();
  }
}
export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly collect = new Collect();
  private readonly stop = new Stop();
  getFlowType() { return 'FieldworkFlow'; }
  getSteps() { return StepList.startStep(this.collect).otherSteps(this.stop); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[fieldworkInput,fieldworkResult]}; }
  stopFieldwork(ctx: Context): RPCResult<boolean> {
    const input = fieldworkInput.get(ctx);
    if (!input || fieldworkResult.get(ctx)) return {output:false};
    return {output:true, cancelingSteps:[Collect], nextSteps:[StepMovement.of(Stop,input)]};
  }
  handleTimeout(ctx: AsyncContext): StepDecision {
    const input = fieldworkInput.get(ctx);
    if (input && !fieldworkResult.get(ctx)) fieldworkResult.set(ctx, {fieldworkNumber:input.fieldworkNumber,panel:input.panel,status:'failed'});
    return gracefulComplete();
  }
}
declareRPCMethod(FieldworkFlow, 'stopFieldwork', {outputCodec:booleanCodec, lockAttributes:[fieldworkResult.lock()]});

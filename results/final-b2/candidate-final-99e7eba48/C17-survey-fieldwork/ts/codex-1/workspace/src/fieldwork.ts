import { Attribute, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, StepList, type StepOptions, jsonCodec, gracefulComplete } from '@superdurable/dex';

export interface FieldworkInput { fieldworkNumber: string; panel: string; questionnaire: string }
export interface FieldworkResult { panel: string; count?: number; failure?: string }
export const fieldworkResult = new Attribute('fieldwork-result', jsonCodec<FieldworkResult>());

// The panel-service substitute returns a deterministic outcome. Production must
// replace this with an idempotent, cancellable integration that ends payment.
async function panelCount(panel: string, _questionnaire: string, signal: AbortSignal): Promise<FieldworkResult> {
  signal.throwIfAborted();
  return panel.startsWith('fail:') ? { panel, failure: 'Panel service failed' } : { panel, count: 100 };
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service for the final response count."
class CollectResponses implements Step<FieldworkInput> {
  getStepType() { return 'CollectResponses'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000, executeRetry: { maximumAttempts: 3, totalDurationMs: 200_000 } }; }
  async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    const result = await panelCount(input.panel, input.questionnaire, context.cancellationSignal);
    fieldworkResult.set(context, result);
    return gracefulComplete(result);
  }
}
export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly collect = new CollectResponses();
  getFlowType() { return 'FieldworkFlow'; }
  getSteps() { return StepList.startStep(this.collect); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [fieldworkResult] }; }
}

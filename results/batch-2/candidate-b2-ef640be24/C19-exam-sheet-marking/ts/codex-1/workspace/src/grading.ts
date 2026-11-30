import { Attribute, Context, Flow, PersistenceSchema, Step, StepDecision, StepList, gracefulComplete, jsonCodec } from '@superdurable/dex';

export interface Sheet { gradingNumber: string; sheet: string }
export interface Grade { gradingNumber: string; score: number }
export const grade = new Attribute<Grade>('grade', jsonCodec<Grade>());

// This substitute is deliberately idempotent for a given grading run.
export async function scoreSheet(_sheet: Sheet, _idempotencyKey: string, _signal: AbortSignal): Promise<number> { return 75; }

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Score the sheet and retain its result."
class ScoreSheet implements Step<Sheet> {
  getStepType() { return 'ScoreSheet'; }
  async execute(context: Context, input: Sheet): Promise<StepDecision> {
    const score = await scoreSheet(input, `${context.flowId}:${context.flowStartedAt.toISOString()}`, AbortSignal.timeout(30_000));
    grade.set(context, { gradingNumber: input.gradingNumber, score });
    return gracefulComplete();
  }
}
export class GradingFlow implements Flow<Sheet> {
  private readonly score = new ScoreSheet();
  getFlowType() { return 'GradingFlow'; }
  getSteps() { return StepList.startStep(this.score); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [grade] }; }
}

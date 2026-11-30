import { Attribute, StepList, gracefulComplete, jsonCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Sheet { gradingNumber: string; sheet: string }
export const sheetCodec = jsonCodec<Sheet>({typeName:'Sheet', decode: v => {
  const x = v as Sheet; if (!x || typeof x.gradingNumber !== 'string' || !x.gradingNumber || typeof x.sheet !== 'string') throw new TypeError('Invalid sheet'); return x;
}});
export const gradeResult = new Attribute('gradeResult', jsonCodec<{score:number}>());
// Replace this deterministic stub with an idempotent scoring service keyed by gradingNumber.
async function scoreSheet(_sheet: Sheet): Promise<{score:number}> { return {score: 75}; }
// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Score the sheet and retain its result under its grading number."
class ScoreSheet implements Step<Sheet> {
  readonly inputCodec = sheetCodec;
  getStepType() { return 'ScoreSheet'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 3_700_000, heartbeatTimeoutMs: 3_700_000, executeRetry:{maximumAttempts:3,totalDurationMs:11_200_000}}; }
  async execute(ctx: Context, sheet: Sheet): Promise<StepDecision> { const result = await scoreSheet(sheet); gradeResult.set(ctx,result); return gracefulComplete(result); }
}
export class GradingFlow implements Flow<Sheet> {
  private readonly score = new ScoreSheet();
  getFlowType(){return 'GradingFlow';}
  getSteps(){return StepList.startStep(this.score);}
  getPersistenceSchema():PersistenceSchema{return {attributes:[gradeResult]};}
}

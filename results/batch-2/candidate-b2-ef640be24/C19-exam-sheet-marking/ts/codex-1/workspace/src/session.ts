import { Attribute, Channel, Client, Context, AsyncContext, Flow, PersistenceSchema, Step, StepDecision, StepList, StepMovement, Wait, declareRPCMethod, forceCompleteIfChannelsEmpty, goTo, goToMany, deadEnd, jsonCodec, voidCodec, LongPollTimeoutError, IdReusePolicy } from '@superdurable/dex';
import { GradingFlow, type Sheet } from './grading.js';

export interface Counts { waiting: number; grading: number; graded: number }
export const counts = new Attribute<Counts>('counts', jsonCodec<Counts>());
const sheets = new Channel<Sheet>('sheets', jsonCodec<Sheet>());
const completed = new Channel<string>('completed', jsonCodec<string>());
export interface SessionStart { sheets: Sheet[] }
export const sessionId = (number: string) => `session-${Buffer.from(number).toString("hex")}`;
export const gradingId = (number: string) => `grading-${Buffer.from(number).toString("hex")}`;
export interface Dependencies { client?: Client; grading: GradingFlow }

// dex:group group-id:session group-label:"Marking session"
// dex:explanation text:"Queue the first batch and start the session dispatcher."
class StartSession implements Step<SessionStart> {
  getStepType() { return 'StartSession'; }
  execute(context: Context, input: SessionStart): StepDecision {
    for (const sheet of input.sheets) sheets.publish(context, sheet);
    return goTo(Dispatch, undefined);
  }
}
// dex:group group-id:session group-label:"Marking session"
// dex:explanation text:"Dispatch queued sheets within the session limit and account for completed jobs."
class Dispatch implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'Dispatch'; }
  getStepOptions() { return { executeLockAttributes: [counts.lock()] }; }
  waitFor(context: Context): Wait {
    const c = counts.get(context)!;
    return c.grading < 10 ? Wait.anyOf(sheets.forOne(), completed.forOne()) : Wait.until(completed.forOne());
  }
  execute(context: Context): StepDecision {
    const c = counts.get(context)!;
    const [sheet] = sheets.results(context);
    const [done] = completed.results(context);
    const next = { waiting: c.waiting - (sheet ? 1 : 0), grading: c.grading + (sheet ? 1 : 0) - (done ? 1 : 0), graded: c.graded + (done ? 1 : 0) };
    counts.set(context, next);
    if (sheet) return goToMany(StepMovement.of(RunGrading, sheet), StepMovement.of(Dispatch, undefined));
    if (next.grading === 0) return forceCompleteIfChannelsEmpty(undefined, StepMovement.of(Dispatch, undefined), sheets);
    return goTo(Dispatch, undefined);
  }
}
// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Start the independently tracked grading job and wait for its completion."
class RunGrading implements Step<Sheet> {
  constructor(private readonly deps: Dependencies) {}
  getStepType() { return 'RunGrading'; }
  getStepOptions() { return { executeMethodTimeoutMs: 3_900_000, heartbeatTimeoutMs: 60_000 }; }
  async execute(context: AsyncContext, sheet: Sheet): Promise<StepDecision> {
    const client = this.deps.client!;
    const id = gradingId(sheet.gradingNumber);
    await client.startFlow(this.deps.grading, id, sheet, { idReusePolicy: IdReusePolicy.DISALLOW, requestId: `initial:${id}`, ignoreAlreadyStarted: true });
    for (;;) {
      try {
        const result = await client.waitForFlow(id, 30_000);
        if (result.status !== 'completed') throw new Error(`Grading ${id} ended ${result.status}`);
        completed.publish(context, sheet.gradingNumber);
        return deadEnd();
      } catch (error) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
        await context.recordHeartbeat(undefined);
      }
    }
  }
}
export class MarkingSessionFlow implements Flow<SessionStart> {
  private readonly start = new StartSession();
  private readonly dispatch = new Dispatch();
  private readonly run: RunGrading;
  constructor(deps: Dependencies) { this.run = new RunGrading(deps); }
  getFlowType() { return 'MarkingSessionFlow'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(this.dispatch, this.run); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [counts], channels: [sheets, completed] }; }
  submitSheet(context: Context, sheet: Sheet): { output: 'accepted' | 'full' } {
    if (!sheet.gradingNumber || !sheet.sheet) throw new TypeError('gradingNumber and sheet are required');
    const c = counts.get(context)!;
    if (c.waiting >= 2000) return { output: 'full' };
    counts.set(context, { ...c, waiting: c.waiting + 1 });
    sheets.publish(context, sheet);
    return { output: 'accepted' };
  }
}
declareRPCMethod(MarkingSessionFlow, 'submitSheet', { lockAttributes: [counts.lock()] });

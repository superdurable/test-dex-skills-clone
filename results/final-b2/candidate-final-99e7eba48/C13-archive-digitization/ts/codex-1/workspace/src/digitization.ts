import { Attribute, Channel, Join, StepList, StepMovement, Timer, Wait, booleanCodec, doubleCodec, joinRoundCodec, goTo, goToMany, gracefulComplete, declareRPCMethod, type Context, type Flow, type JoinRound, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface DigitizationInput { customerId: string; boxes: number }
type Branch = { input: DigitizationInput; round: JoinRound };
type Box = Branch & { box: number };
export const stopRequested = new Attribute('stop-requested', booleanCodec);
export const ocrDone = new Attribute('ocr-done', doubleCodec);
export const colorDone = new Attribute('color-done', doubleCodec);
export const ocrStopped = new Attribute('ocr-stopped-early', booleanCodec);
export const colorStopped = new Attribute('color-stopped-early', booleanCodec);
export const totalBoxes = new Attribute('total-boxes', doubleCodec);
const ocrStop = new Channel('ocr-stop', booleanCodec);
const colorStop = new Channel('color-stop', booleanCodec);
const completed = new Join('branches-completed', booleanCodec);

// Fixed stand-ins. A real provider must accept the stable key and deduplicate it,
// including after a lost response; see README before replacing these functions.
async function recognizeText(_customer: string, _box: number, _key: string): Promise<string> { return 'recognized'; }
async function correctColor(_customer: string, _box: number, _key: string): Promise<string> { return 'corrected'; }

// dex:group group-id:setup group-label:"Digitization"
// dex:explanation text:"Start both independent branches and wait for both to finish."
class BeginDigitization implements Step<DigitizationInput> {
 getStepType() { return 'BeginDigitization'; }
 execute(c: Context, input: DigitizationInput): StepDecision {
  if (!input.customerId || !Number.isInteger(input.boxes) || input.boxes < 1 || input.boxes > 2000) throw new Error('customerId and 1–2000 boxes required');
  totalBoxes.set(c, input.boxes);
  return goToMany(...completed.fork(c, [
   round => StepMovement.of(ReserveOcrBox, {input, round}),
   round => StepMovement.of(ReserveColorBox, {input, round}),
  ], round => StepMovement.of(FinishDigitization, round)));
 }
}
// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Reserve the next OCR box unless a stop has been requested."
class ReserveOcrBox implements Step<Branch> {
 getStepType() { return 'ReserveOcrBox'; }
 getStepOptions(): StepOptions { return { executeLockAttributes: [stopRequested.lock()] }; }
 execute(c: Context, b: Branch): StepDecision {
  const done = ocrDone.get(c);
  if (done >= b.input.boxes) return completed.endBranch(c, b.round, false);
  if (stopRequested.get(c)) { ocrStopped.set(c, true); return completed.endBranch(c, b.round, true); }
  return goTo(RecognizeBox, {...b, box: done + 1});
 }
}
// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognize one reserved box and record its completion."
class RecognizeBox implements Step<Box> {
 getStepType() { return 'RecognizeBox'; }
 getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 21 * 60_000, heartbeatTimeoutMs: 21 * 60_000, executeRetry: { maximumAttempts: 3, totalDurationMs: 65 * 60_000 }, executeDurability: 'sync' }; }
 async execute(c: Context, b: Box): Promise<StepDecision> {
  await recognizeText(b.input.customerId, b.box, `${c.flowId}:ocr:${b.box}`);
  ocrDone.set(c, b.box);
  if (b.box === b.input.boxes) return completed.endBranch(c, b.round, false);
  return goTo(PauseOcr, b);
 }
}
// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Wait one minute between OCR boxes or react to a stop."
class PauseOcr implements Step<Branch> {
 getStepType() { return 'PauseOcr'; }
 waitFor(): Wait { return Wait.anyOf(Timer.byDuration(60_000, 'ocr-pause'), ocrStop.forOne()); }
 execute(_c: Context, b: Branch): StepDecision { return goTo(ReserveOcrBox, b); }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Reserve the next color box unless a stop has been requested."
class ReserveColorBox implements Step<Branch> {
 getStepType() { return 'ReserveColorBox'; }
 getStepOptions(): StepOptions { return { executeLockAttributes: [stopRequested.lock()] }; }
 execute(c: Context, b: Branch): StepDecision {
  const done = colorDone.get(c);
  if (done >= b.input.boxes) return completed.endBranch(c, b.round, false);
  if (stopRequested.get(c)) { colorStopped.set(c, true); return completed.endBranch(c, b.round, true); }
  return goTo(CorrectBox, {...b, box: done + 1});
 }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Correct one reserved box and record its completion."
class CorrectBox implements Step<Box> {
 getStepType() { return 'CorrectBox'; }
 getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 21 * 60_000, heartbeatTimeoutMs: 21 * 60_000, executeRetry: { maximumAttempts: 3, totalDurationMs: 65 * 60_000 }, executeDurability: 'sync' }; }
 async execute(c: Context, b: Box): Promise<StepDecision> {
  await correctColor(b.input.customerId, b.box, `${c.flowId}:color:${b.box}`);
  colorDone.set(c, b.box);
  if (b.box === b.input.boxes) return completed.endBranch(c, b.round, false);
  return goTo(PauseColor, b);
 }
}
// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Wait one minute between color boxes or react to a stop."
class PauseColor implements Step<Branch> {
 getStepType() { return 'PauseColor'; }
 waitFor(): Wait { return Wait.anyOf(Timer.byDuration(60_000, 'color-pause'), colorStop.forOne()); }
 execute(_c: Context, b: Branch): StepDecision { return goTo(ReserveColorBox, b); }
}
// dex:group group-id:setup group-label:"Digitization"
// dex:explanation text:"Finish after both branches have finished or stopped."
class FinishDigitization implements Step<JoinRound> {
 readonly inputCodec = joinRoundCodec;
 getStepType() { return 'FinishDigitization'; }
 waitFor(_c: Context, round: JoinRound): Wait { return Wait.until(completed.forAllBranches(round)); }
 execute(): StepDecision { return gracefulComplete(); }
}
export class DigitizationFlow implements Flow<DigitizationInput> {
 private readonly begin = new BeginDigitization();
 private readonly reserveOcr = new ReserveOcrBox(); private readonly ocr = new RecognizeBox(); private readonly pauseOcr = new PauseOcr();
 private readonly reserveColor = new ReserveColorBox(); private readonly color = new CorrectBox(); private readonly pauseColor = new PauseColor(); private readonly finish = new FinishDigitization();
 getFlowType() { return 'DigitizationFlow'; }
 getSteps(): StepList<DigitizationInput> { return StepList.startStep(this.begin).otherSteps(this.reserveOcr, this.ocr, this.pauseOcr, this.reserveColor, this.color, this.pauseColor, this.finish); }
 getPersistenceSchema(): PersistenceSchema { return { attributes: [stopRequested, ocrDone, colorDone, ocrStopped, colorStopped, totalBoxes], channels: [ocrStop, colorStop, completed] }; }
 requestStop(c: Context): RPCResult<boolean> {
  if (stopRequested.get(c)) return {output: false};
  stopRequested.set(c, true); ocrStop.publish(c, true); colorStop.publish(c, true);
  return {output: true};
 }
}
declareRPCMethod(DigitizationFlow, 'requestStop', { outputCodec: booleanCodec, lockAttributes: [stopRequested.lock()] });

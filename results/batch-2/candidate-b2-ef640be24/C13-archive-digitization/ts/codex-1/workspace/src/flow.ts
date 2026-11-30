import { Attribute, Channel, Context, Flow, Join, JoinRound, PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, booleanCodec, doubleCodec, goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, rpc, stringCodec } from '@superdurable/dex';

export interface Digitization { customerId: string; collectionId: string; boxes: number }
interface Branch { round: JoinRound; request: Digitization }
export interface Progress { done: number; stoppedEarly: boolean; inFlight: number | null }
const requestCodec = jsonCodec<Digitization>({typeName:'Digitization', decode(v) { const x = v as Digitization; if (!x || typeof x.customerId !== 'string' || !x.customerId || typeof x.collectionId !== 'string' || !x.collectionId || !Number.isInteger(x.boxes) || x.boxes < 1 || x.boxes > 2000) throw new Error('Invalid digitization'); return x; }});
const stopRequested = new Attribute('stop-requested', booleanCodec);
export const ocrProgress = new Attribute<Progress>('ocr-progress', jsonCodec<Progress>());
export const colorProgress = new Attribute<Progress>('color-progress', jsonCodec<Progress>());
export const requestAttribute = new Attribute<Digitization>('request', requestCodec);
const ocrStop = new Channel('ocr-stop', booleanCodec);
const colorStop = new Channel('color-stop', booleanCodec);
const finished = new Join('finished', stringCodec);
const initial = (): Progress => ({done:0, stoppedEarly:false, inFlight:null});

// Fixed-result stand-ins. A real service must deduplicate the stable key, including
// after a successful call whose Dex commit was interrupted by a crash.
async function recognizeText(_customer: string, _collection: string, _box: number, _key: string): Promise<string> { return 'ok'; }
async function correctColor(_customer: string, _collection: string, _box: number, _key: string): Promise<string> { return 'ok'; }

// dex:group group-id:start group-label:"Digitization"
// dex:explanation text:"Start the two independent processing branches."
class Start implements Step<Digitization> {
 readonly inputCodec = requestCodec;
 getStepType() { return 'Start'; }
 execute(ctx: Context, request: Digitization): StepDecision {
  requestAttribute.set(ctx, request); ocrProgress.set(ctx, initial()); colorProgress.set(ctx, initial());
  return goToMany(...finished.fork(ctx, [r => StepMovement.of(AdmitOcr, {round:r, request}), r => StepMovement.of(AdmitColor, {round:r, request})], r => StepMovement.of(AwaitBoth, r)));
 }
}

// dex:group group-id:ocr group-label:"Ocr"
// dex:explanation text:"Atomically decide whether to start the next Ocr box."
class AdmitOcr implements Step<Branch> {
 getStepType() { return 'AdmitOcr'; }
 getStepOptions(): StepOptions { return {executeLockAttributes:[stopRequested.lock()]}; }
 execute(ctx: Context, b: Branch): StepDecision {
  const p = ocrProgress.get(ctx) ?? initial();
  if (stopRequested.get(ctx) || p.done >= b.request.boxes) {
   ocrProgress.set(ctx, {...p, stoppedEarly:p.done < b.request.boxes, inFlight:null});
   return finished.endBranch(ctx, b.round, 'Ocr');
  }
  ocrProgress.set(ctx, {...p, inFlight:p.done+1});
  return goTo(ProcessOcr, b);
 }
}
// dex:group group-id:ocr group-label:"Ocr"
// dex:explanation text:"Process one admitted box and commit its progress."
class ProcessOcr implements Step<Branch> {
 getStepType() { return 'ProcessOcr'; }
 getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 25*60_000, executeDurability:'sync'}; }
 async execute(ctx: Context, b: Branch): Promise<StepDecision> {
  const p = ocrProgress.get(ctx)!; const box = p.inFlight!;
  await recognizeText(b.request.customerId, b.request.collectionId, box, `${ctx.flowId}:ocr:${box}`);
  ocrProgress.set(ctx, {done:box, stoppedEarly:false, inFlight:null});
  if (box === b.request.boxes) return finished.endBranch(ctx, b.round, 'Ocr');
  return goTo(PauseOcr, b);
 }
}
// dex:group group-id:ocr group-label:"Ocr"
// dex:explanation text:"Wait one minute between boxes or wake when stopped."
class PauseOcr implements Step<Branch> {
 getStepType() { return 'PauseOcr'; }
 waitFor(): Wait { return Wait.anyOf(ocrStop.forOne(), Timer.byDuration(60_000, 'ocr-pause')); }
 execute(_ctx: Context, b: Branch): StepDecision { return goTo(AdmitOcr, b); }
}

// dex:group group-id:color group-label:"Color"
// dex:explanation text:"Atomically decide whether to start the next Color box."
class AdmitColor implements Step<Branch> {
 getStepType() { return 'AdmitColor'; }
 getStepOptions(): StepOptions { return {executeLockAttributes:[stopRequested.lock()]}; }
 execute(ctx: Context, b: Branch): StepDecision {
  const p = colorProgress.get(ctx) ?? initial();
  if (stopRequested.get(ctx) || p.done >= b.request.boxes) {
   colorProgress.set(ctx, {...p, stoppedEarly:p.done < b.request.boxes, inFlight:null});
   return finished.endBranch(ctx, b.round, 'Color');
  }
  colorProgress.set(ctx, {...p, inFlight:p.done+1});
  return goTo(ProcessColor, b);
 }
}
// dex:group group-id:color group-label:"Color"
// dex:explanation text:"Process one admitted box and commit its progress."
class ProcessColor implements Step<Branch> {
 getStepType() { return 'ProcessColor'; }
 getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 25*60_000, executeDurability:'sync'}; }
 async execute(ctx: Context, b: Branch): Promise<StepDecision> {
  const p = colorProgress.get(ctx)!; const box = p.inFlight!;
  await correctColor(b.request.customerId, b.request.collectionId, box, `${ctx.flowId}:color:${box}`);
  colorProgress.set(ctx, {done:box, stoppedEarly:false, inFlight:null});
  if (box === b.request.boxes) return finished.endBranch(ctx, b.round, 'Color');
  return goTo(PauseColor, b);
 }
}
// dex:group group-id:color group-label:"Color"
// dex:explanation text:"Wait one minute between boxes or wake when stopped."
class PauseColor implements Step<Branch> {
 getStepType() { return 'PauseColor'; }
 waitFor(): Wait { return Wait.anyOf(colorStop.forOne(), Timer.byDuration(60_000, 'color-pause')); }
 execute(_ctx: Context, b: Branch): StepDecision { return goTo(AdmitColor, b); }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Finish after both processing branches have ended."
class AwaitBoth implements Step<JoinRound> {
 readonly inputCodec = joinRoundCodec;
 getStepType() { return 'AwaitBoth'; }
 waitFor(_ctx: Context, r: JoinRound): Wait { return Wait.until(finished.forAllBranches(r)); }
 execute(_ctx: Context, _r: JoinRound): StepDecision { return gracefulComplete(); }
}
export class DigitizationFlow implements Flow<Digitization> {
 private readonly start = new Start();
 private readonly admitOcr = new AdmitOcr();
 private readonly processOcr = new ProcessOcr();
 private readonly pauseOcr = new PauseOcr();
 private readonly admitColor = new AdmitColor();
 private readonly processColor = new ProcessColor();
 private readonly pauseColor = new PauseColor();
 private readonly awaitBoth = new AwaitBoth();
 getFlowType() { return 'DigitizationFlow'; }
 getSteps(): StepList<Digitization> { return StepList.startStep(this.start).otherSteps(this.admitOcr,this.processOcr,this.pauseOcr,this.admitColor,this.processColor,this.pauseColor,this.awaitBoth); }
 getPersistenceSchema(): PersistenceSchema { return {attributes:[stopRequested,ocrProgress,colorProgress,requestAttribute],channels:[ocrStop,colorStop,finished]}; }
 @rpc({lockAttributes:[stopRequested.lock()]})
 stopDigitization(ctx: Context): RPCResult<void> { stopRequested.set(ctx,true); ocrStop.publish(ctx,true); colorStop.publish(ctx,true); return {output:undefined}; }
}

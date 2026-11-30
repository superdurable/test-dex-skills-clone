import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  booleanCodec, declareRPCMethod, goTo, goToMany, gracefulComplete, jsonCodec,
  voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { boxTimeoutMs, type BoxServices, type Service } from "./services.js";

export interface Collection {
  collectionId: string;
  boxCount: number;
}

export interface Progress {
  boxesDone: number;
  status: "ready" | "processing" | "cooling" | "finished" | "stopped" | "failed";
  nextBoxAt?: number;
  error?: string;
}

const oneMinuteMs = 60_000;

export const collection = new Attribute("collection", jsonCodec<Collection>());
export const stopRequested = new Attribute("stop-requested", booleanCodec);
export const ocrProgress = new Attribute("ocr-progress", jsonCodec<Progress>());
export const colorProgress = new Attribute("color-progress", jsonCodec<Progress>());
export const initialProgress: Progress = { boxesDone: 0, status: "ready" };

const wakeOcr = new Channel("wake-ocr", booleanCodec);
const wakeColor = new Channel("wake-color", booleanCodec);

function readCollection(context: Context): Collection {
  const value = collection.get(context);
  if (!value) throw new Error("Collection details were not initialized");
  return value;
}

function readProgress(context: Context, progress: Attribute<Progress>): Progress {
  return progress.get(context) ?? initialProgress;
}

// The released SDK encodes durable timers in whole seconds. Round up to
// preserve the full cooldown across worker delays and restarts.
function cooldownRemaining(context: Context, progress: Attribute<Progress>): number {
  const remaining = (readProgress(context, progress).nextBoxAt ?? 0) - Date.now();
  return Math.ceil(remaining / 1_000) * 1_000;
}

// The stop RPC takes both locks. Each track only takes its own lock, and only
// for the short commit that admits a box or records that the track stopped.
function admitBox(context: Context, progress: Attribute<Progress>): boolean {
  const { boxesDone } = readProgress(context, progress);
  if (stopRequested.get(context)) {
    progress.set(context, { boxesDone, status: "stopped" });
    return false;
  }
  progress.set(context, { boxesDone, status: "processing" });
  return true;
}

async function processBox(
  context: AsyncContext,
  services: BoxServices,
  service: Service,
  progress: Attribute<Progress>,
): Promise<boolean> {
  const { collectionId, boxCount } = readCollection(context);
  const boxNumber = readProgress(context, progress).boxesDone + 1;

  await services.process(service, collectionId, boxNumber, context.cancellationSignal);

  if (boxNumber === boxCount) {
    progress.set(context, { boxesDone: boxNumber, status: "finished" });
    return true;
  }

  progress.set(context, {
    boxesDone: boxNumber,
    status: "cooling",
    nextBoxAt: Date.now() + oneMinuteMs,
  });
  return false;
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start both processing tracks independently."
class StartDigitization implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "StartDigitization"; }

  execute(context: Context, _input: void): StepDecision {
    if (readCollection(context).boxCount === 0) {
      ocrProgress.set(context, { boxesDone: 0, status: "finished" });
      colorProgress.set(context, { boxesDone: 0, status: "finished" });
      return gracefulComplete();
    }
    return goToMany(StepMovement.of(AdmitOcrBox, undefined), StepMovement.of(AdmitColorBox, undefined));
  }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Wait for the OCR cooldown or a stop request and decide whether to admit a box."
class AdmitOcrBox implements Step<void> {
  getStepType() { return "AdmitOcrBox"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: [ocrProgress.lock()] };
  }

  waitFor(context: Context): Wait {
    const delay = cooldownRemaining(context, ocrProgress);
    if (delay <= 0 || stopRequested.get(context)) return Wait.skipImmediately();
    return Wait.anyOf(wakeOcr.forOne("stop"), Timer.byDuration(delay, "ocr-cooldown"));
  }

  execute(context: Context): StepDecision {
    if (!admitBox(context, ocrProgress)) return gracefulComplete();
    return goTo(RecognizeBox, undefined);
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Wait for the color correction cooldown or a stop request and decide whether to admit a box."
class AdmitColorBox implements Step<void> {
  getStepType() { return "AdmitColorBox"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: [colorProgress.lock()] };
  }

  waitFor(context: Context): Wait {
    const delay = cooldownRemaining(context, colorProgress);
    if (delay <= 0 || stopRequested.get(context)) return Wait.skipImmediately();
    return Wait.anyOf(wakeColor.forOne("stop"), Timer.byDuration(delay, "color-cooldown"));
  }

  execute(context: Context): StepDecision {
    if (!admitBox(context, colorProgress)) return gracefulComplete();
    return goTo(CorrectBox, undefined);
  }
}

const boxOptions = {
  executeMethodTimeoutMs: boxTimeoutMs,
  heartbeatTimeoutMs: boxTimeoutMs,
  executeRetry: { totalDurationMs: 4 * 60 * oneMinuteMs },
} satisfies StepOptions;

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognize the text in an admitted box and checkpoint its completion."
class RecognizeBox implements Step<void> {
  constructor(private readonly services: BoxServices) {}
  getStepType() { return "RecognizeBox"; }
  getStepOptions(): StepOptions {
    return { ...boxOptions, executeFailure: ExecuteFailure.proceedTo(RecordOcrFailure) };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    if (await processBox(context, this.services, "ocr", ocrProgress)) return gracefulComplete();
    return goTo(AdmitOcrBox, undefined);
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Clean the images in an admitted box and checkpoint its completion."
class CorrectBox implements Step<void> {
  constructor(private readonly services: BoxServices) {}
  getStepType() { return "CorrectBox"; }
  getStepOptions(): StepOptions {
    return { ...boxOptions, executeFailure: ExecuteFailure.proceedTo(RecordColorFailure) };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    if (await processBox(context, this.services, "color-correction", colorProgress)) return gracefulComplete();
    return goTo(AdmitColorBox, undefined);
  }
}

function recordFailure(context: Context, progress: Attribute<Progress>): void {
  progress.set(context, {
    boxesDone: readProgress(context, progress).boxesDone,
    status: "failed",
    error: context.recoveryError?.detail ?? "The service did not confirm the box.",
  });
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Record an OCR failure after the box retry budget is exhausted."
class RecordOcrFailure implements Step<void> {
  getStepType() { return "RecordOcrFailure"; }
  execute(context: Context): StepDecision {
    recordFailure(context, ocrProgress);
    return gracefulComplete();
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Record a color correction failure after the box retry budget is exhausted."
class RecordColorFailure implements Step<void> {
  getStepType() { return "RecordColorFailure"; }
  execute(context: Context): StepDecision {
    recordFailure(context, colorProgress);
    return gracefulComplete();
  }
}

export class DigitizationFlow implements Flow<void> {
  private readonly start = new StartDigitization();
  private readonly admitOcr = new AdmitOcrBox();
  private readonly admitColor = new AdmitColorBox();
  private readonly recognize: RecognizeBox;
  private readonly correct: CorrectBox;
  private readonly ocrFailure = new RecordOcrFailure();
  private readonly colorFailure = new RecordColorFailure();

  constructor(services: BoxServices) {
    this.recognize = new RecognizeBox(services);
    this.correct = new CorrectBox(services);
  }

  getFlowType() { return "DigitizationFlow"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.start).otherSteps(
      this.admitOcr, this.admitColor, this.recognize, this.correct, this.ocrFailure, this.colorFailure,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [collection, stopRequested, ocrProgress, colorProgress],
      channels: [wakeOcr, wakeColor],
    };
  }

  requestStop(context: Context): void {
    if (stopRequested.get(context)) return;
    stopRequested.set(context, true);
    wakeOcr.publish(context, true);
    wakeColor.publish(context, true);
  }
}

declareRPCMethod(DigitizationFlow, "requestStop", {
  lockAttributes: [ocrProgress.lock(), colorProgress.lock()],
});

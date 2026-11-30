import {
  Attribute, StepList, StepMovement, Timer, Wait, gracefulComplete, goTo, goToMany, jsonCodec,
  ExecuteFailure, booleanCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions, rpc,
} from "@superdurable/dex";
import { PermanentServiceError, processBox, type Kind } from "./services.js";

export interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
}
interface LaneInput extends DigitizationInput {
  /** Number of boxes already finished by this lane; the next box to process (1-based) is next + 1. */
  readonly next: number;
}
export interface LaneStatus {
  readonly boxesDone: number;
  readonly boxCount: number;
  /** running | completed | stopped (stoppedEarly is true for stopped) */
  readonly state: "running" | "completed" | "stopped";
  readonly stoppedEarly: boolean;
  readonly reason?: string;
}

const inputCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode: (v) => {
    const c = v as Partial<DigitizationInput>;
    if (typeof c.collectionId !== "string" || !c.collectionId || !Number.isInteger(c.boxCount) || (c.boxCount as number) < 0) {
      throw new TypeError("invalid DigitizationInput");
    }
    return { collectionId: c.collectionId, boxCount: c.boxCount as number };
  },
});
const laneInputCodec = jsonCodec<LaneInput>({
  typeName: "LaneInput",
  decode: (v) => {
    const c = v as Partial<LaneInput>;
    if (typeof c.collectionId !== "string" || !Number.isInteger(c.boxCount) || !Number.isInteger(c.next)) {
      throw new TypeError("invalid LaneInput");
    }
    return { collectionId: c.collectionId, boxCount: c.boxCount as number, next: c.next as number };
  },
});
const statusCodec = jsonCodec<LaneStatus>({ typeName: "LaneStatus" });

const ocrStatus = new Attribute("ocr-status", statusCodec);
const colorStatus = new Attribute("color-status", statusCodec);
const stopRequested = new Attribute("stop-requested", booleanCodec);

const PAUSE_MS = 60_000; // required pause between two boxes of the same service
const BOX_STEP_OPTIONS: StepOptions = {
  // a box takes 5-20 minutes; the call is silent that long
  executeMethodTimeoutMs: 60 * 60_000,
  heartbeatTimeoutMs: 60 * 60_000,
  executeRetry: { totalDurationMs: 24 * 60 * 60_000 },
};

function laneState(boxesDone: number, input: DigitizationInput, state: LaneStatus["state"], reason?: string): LaneStatus {
  return { boxesDone, boxCount: input.boxCount, state, stoppedEarly: state === "stopped", ...(reason ? { reason } : {}) };
}

async function runBox(
  kind: Kind, status: Attribute<LaneStatus>, context: AsyncContext, input: LaneInput, self: Step<LaneInput>,
): Promise<StepDecision> {
  if (input.next >= input.boxCount) {
    status.set(context, laneState(input.next, input, "completed"));
    return gracefulComplete(undefined);
  }
  // A new Execute reads a fresh snapshot, so a stop committed before this box starts is seen here.
  if (stopRequested.get(context)) {
    status.set(context, laneState(input.next, input, "stopped", "stopped by archivist"));
    return gracefulComplete(undefined);
  }
  const box = input.next + 1;
  try {
    // Never cancelled by stop: a started box is always finished.
    await processBox(kind, input.collectionId, box, context.cancellationSignal);
  } catch (error) {
    if (error instanceof PermanentServiceError) {
      status.set(context, laneState(input.next, input, "stopped", error.message));
      return gracefulComplete(undefined);
    }
    throw error;
  }
  const done = input.next + 1;
  status.set(context, laneState(done, input, done >= input.boxCount ? "completed" : "running"));
  if (done >= input.boxCount) return gracefulComplete(undefined);
  return goTo(self, { ...input, next: done });
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognizes one box through the OCR service, then loops to the next box after a 1-minute pause."
class OcrBox implements Step<LaneInput> {
  public readonly inputCodec = laneInputCodec;
  public getStepType(): string { return "OcrBox"; }
  public getStepOptions(): StepOptions {
    return { ...BOX_STEP_OPTIONS, executeFailure: ExecuteFailure.proceedTo(OcrFailed) };
  }
  public waitFor(_c: Context, input: LaneInput): Wait {
    return input.next > 0 ? Wait.until(Timer.byDuration(PAUSE_MS)) : Wait.skipImmediately();
  }
  public execute(context: AsyncContext, input: LaneInput): Promise<StepDecision> {
    return runBox("ocr", ocrStatus, context, input, this);
  }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Records that the OCR lane stopped early after its retries ran out."
class OcrFailed implements Step<LaneInput> {
  public readonly inputCodec = laneInputCodec;
  public getStepType(): string { return "OcrFailed"; }
  public execute(context: Context, input: LaneInput): StepDecision {
    ocrStatus.set(context, laneState(input.next, input, "stopped", `failed: ${context.recoveryError?.detail ?? "unknown"}`));
    return gracefulComplete(undefined);
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Cleans up one box through the color correction service, then loops to the next box after a 1-minute pause."
class ColorBox implements Step<LaneInput> {
  public readonly inputCodec = laneInputCodec;
  public getStepType(): string { return "ColorBox"; }
  public getStepOptions(): StepOptions {
    return { ...BOX_STEP_OPTIONS, executeFailure: ExecuteFailure.proceedTo(ColorFailed) };
  }
  public waitFor(_c: Context, input: LaneInput): Wait {
    return input.next > 0 ? Wait.until(Timer.byDuration(PAUSE_MS)) : Wait.skipImmediately();
  }
  public execute(context: AsyncContext, input: LaneInput): Promise<StepDecision> {
    return runBox("color", colorStatus, context, input, this);
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Records that the color correction lane stopped early after its retries ran out."
class ColorFailed implements Step<LaneInput> {
  public readonly inputCodec = laneInputCodec;
  public getStepType(): string { return "ColorFailed"; }
  public execute(context: Context, input: LaneInput): StepDecision {
    colorStatus.set(context, laneState(input.next, input, "stopped", `failed: ${context.recoveryError?.detail ?? "unknown"}`));
    return gracefulComplete(undefined);
  }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts the two independent lanes, text recognition and color correction."
class StartLanes implements Step<DigitizationInput> {
  public readonly inputCodec = inputCodec;
  public constructor(private readonly ocr: OcrBox, private readonly color: ColorBox) {}
  public getStepType(): string { return "StartLanes"; }
  public execute(context: Context, input: DigitizationInput): StepDecision {
    ocrStatus.set(context, laneState(0, input, "running"));
    colorStatus.set(context, laneState(0, input, "running"));
    const lane: LaneInput = { ...input, next: 0 };
    return goToMany(StepMovement.of(this.ocr, lane), StepMovement.of(this.color, lane));
  }
}

export class DigitizationFlow implements Flow<DigitizationInput> {
  private readonly ocr = new OcrBox();
  private readonly color = new ColorBox();
  private readonly ocrFailed = new OcrFailed();
  private readonly colorFailed = new ColorFailed();
  private readonly start = new StartLanes(this.ocr, this.color);

  public getFlowType(): string { return "DigitizationFlow"; }
  public getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.start).otherSteps(this.ocr, this.color, this.ocrFailed, this.colorFailed);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [ocrStatus, colorStatus, stopRequested] };
  }

  /** Archivist stop: lanes finish the box in progress and start no other. Never cancels a Step. */
  @rpc({ outputCodec: booleanCodec })
  public stopDigitization(context: Context): RPCResult<boolean> {
    stopRequested.set(context, true);
    return { output: true };
  }
}

export { ocrStatus, colorStatus, stopRequested };

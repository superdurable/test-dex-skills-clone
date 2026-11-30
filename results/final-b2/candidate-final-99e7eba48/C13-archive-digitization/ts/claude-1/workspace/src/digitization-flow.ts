import {
  Attribute,
  ExecuteFailure,
  Wait,
  Timer,
  StepList,
  StepMovement,
  booleanCodec,
  doubleCodec,
  stringCodec,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { ArchiveServices } from "./services.js";

export interface DigitizationRequest {
  readonly collectionId: string;
  readonly customerId: string;
  readonly boxCount: number; // 0..2000
}

/** Input of one box iteration of one kind of work. */
export interface BoxWork {
  readonly collectionId: string;
  readonly customerId: string;
  readonly boxCount: number;
  readonly boxIndex: number; // zero-based; equals the number of boxes already done
}

export interface KindState {
  readonly boxesDone: number;
  readonly status: string; // "running" | "completed" | "stopped" | "failed"
  readonly stoppedEarly: boolean;
}

export interface DigitizationState {
  readonly boxCount: number;
  readonly stopRequested: boolean;
  readonly ocr: KindState;
  readonly colorCorrection: KindState;
}

export const PAUSE_BETWEEN_BOXES_MS = 60_000; // 1 minute per customer, per service
const METHOD_TIMEOUT_MS = 25 * 60_000; // 20 min worst case plus margin
const MAX_ATTEMPTS = 3;

const requestCodec = jsonCodec<DigitizationRequest>({
  typeName: "DigitizationRequest",
  decode: (value) => {
    const c = value as Partial<DigitizationRequest>;
    if (typeof c.collectionId !== "string" || typeof c.customerId !== "string" ||
      typeof c.boxCount !== "number" || !Number.isInteger(c.boxCount) || c.boxCount < 0 || c.boxCount > 2000) {
      throw new TypeError("invalid DigitizationRequest");
    }
    return { collectionId: c.collectionId, customerId: c.customerId, boxCount: c.boxCount };
  },
});

const boxWorkCodec = jsonCodec<BoxWork>({
  typeName: "BoxWork",
  decode: (value) => {
    const c = value as Partial<BoxWork>;
    if (typeof c.collectionId !== "string" || typeof c.customerId !== "string" ||
      typeof c.boxCount !== "number" || typeof c.boxIndex !== "number") {
      throw new TypeError("invalid BoxWork");
    }
    return { collectionId: c.collectionId, customerId: c.customerId, boxCount: c.boxCount, boxIndex: c.boxIndex };
  },
});

const boxCountAttribute = new Attribute("box-count", doubleCodec);
const stopRequested = new Attribute("stop-requested", booleanCodec);
const ocrBoxesDone = new Attribute("ocr-boxes-done", doubleCodec);
const ocrStatus = new Attribute("ocr-status", stringCodec);
const colorBoxesDone = new Attribute("color-boxes-done", doubleCodec);
const colorStatus = new Attribute("color-status", stringCodec);

// Heartbeat timeout must cover a provider call that is silent for minutes.
const boxStepOptions = (failure: ExecuteFailureTarget): StepOptions => ({
  executeMethodTimeoutMs: METHOD_TIMEOUT_MS,
  heartbeatTimeoutMs: METHOD_TIMEOUT_MS,
  executeRetry: {
    maximumAttempts: MAX_ATTEMPTS,
    initialIntervalMs: 30_000,
    maximumIntervalMs: 5 * 60_000,
    totalDurationMs: MAX_ATTEMPTS * (METHOD_TIMEOUT_MS + 5 * 60_000),
  },
  executeFailure: failure,
});
type ExecuteFailureTarget = ReturnType<typeof ExecuteFailure.proceedTo>;

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Record the box count and start text recognition and color correction side by side."
class StartDigitization implements Step<DigitizationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "StartDigitization";
  }
  public execute(context: Context, request: DigitizationRequest): StepDecision {
    boxCountAttribute.set(context, request.boxCount);
    ocrBoxesDone.set(context, 0);
    colorBoxesDone.set(context, 0);
    ocrStatus.set(context, "running");
    colorStatus.set(context, "running");
    const work: BoxWork = { ...request, boxIndex: 0 };
    return goToMany(StepMovement.of(RecognizeBoxText, work), StepMovement.of(CorrectBoxColors, work));
  }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognize the text of one box, then continue with the next box unless stopped."
class RecognizeBoxText implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public constructor(private readonly services: ArchiveServices) {}
  public getStepType(): string {
    return "RecognizeBoxText";
  }
  public getStepOptions(): StepOptions {
    return boxStepOptions(ExecuteFailure.proceedTo(RecordOcrFailure));
  }
  public waitFor(_context: Context, work: BoxWork): Wait {
    if (work.boxIndex === 0) {
      return Wait.skipImmediately(); // no pause before the first box
    }
    return Wait.until(Timer.byDuration(PAUSE_BETWEEN_BOXES_MS, `pause-before-box-${work.boxIndex}`));
  }
  public async execute(context: AsyncContext, work: BoxWork): Promise<StepDecision> {
    if (work.boxIndex >= work.boxCount) {
      ocrStatus.set(context, "completed");
      return gracefulComplete("ocr completed");
    }
    if (stopRequested.get(context)) {
      ocrStatus.set(context, "stopped");
      return gracefulComplete("ocr stopped");
    }
    await this.services.recognizeText(work.collectionId, work.boxIndex, `${context.flowId}:ocr:${work.boxIndex}`, context.cancellationSignal);
    const done = work.boxIndex + 1;
    ocrBoxesDone.set(context, done);
    if (done >= work.boxCount) {
      ocrStatus.set(context, "completed");
      return gracefulComplete("ocr completed");
    }
    if (stopRequested.get(context)) {
      ocrStatus.set(context, "stopped");
      return gracefulComplete("ocr stopped");
    }
    return goTo(RecognizeBoxText, { ...work, boxIndex: done });
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Correct the colors of one box, then continue with the next box unless stopped."
class CorrectBoxColors implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public constructor(private readonly services: ArchiveServices) {}
  public getStepType(): string {
    return "CorrectBoxColors";
  }
  public getStepOptions(): StepOptions {
    return boxStepOptions(ExecuteFailure.proceedTo(RecordColorFailure));
  }
  public waitFor(_context: Context, work: BoxWork): Wait {
    if (work.boxIndex === 0) {
      return Wait.skipImmediately(); // no pause before the first box
    }
    return Wait.until(Timer.byDuration(PAUSE_BETWEEN_BOXES_MS, `pause-before-box-${work.boxIndex}`));
  }
  public async execute(context: AsyncContext, work: BoxWork): Promise<StepDecision> {
    if (work.boxIndex >= work.boxCount) {
      colorStatus.set(context, "completed");
      return gracefulComplete("color correction completed");
    }
    if (stopRequested.get(context)) {
      colorStatus.set(context, "stopped");
      return gracefulComplete("color correction stopped");
    }
    await this.services.correctColors(work.collectionId, work.boxIndex, `${context.flowId}:color:${work.boxIndex}`, context.cancellationSignal);
    const done = work.boxIndex + 1;
    colorBoxesDone.set(context, done);
    if (done >= work.boxCount) {
      colorStatus.set(context, "completed");
      return gracefulComplete("color correction completed");
    }
    if (stopRequested.get(context)) {
      colorStatus.set(context, "stopped");
      return gracefulComplete("color correction stopped");
    }
    return goTo(CorrectBoxColors, { ...work, boxIndex: done });
  }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Record that text recognition failed after all retries and end that kind of work."
class RecordOcrFailure implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public getStepType(): string {
    return "RecordOcrFailure";
  }
  public execute(context: Context, _work: BoxWork): StepDecision {
    ocrStatus.set(context, "failed");
    return gracefulComplete("ocr failed");
  }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Record that color correction failed after all retries and end that kind of work."
class RecordColorFailure implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public getStepType(): string {
    return "RecordColorFailure";
  }
  public execute(context: Context, _work: BoxWork): StepDecision {
    colorStatus.set(context, "failed");
    return gracefulComplete("color correction failed");
  }
}

export class DigitizationFlow implements Flow<DigitizationRequest> {
  private readonly startDigitization = new StartDigitization();
  private readonly recognizeBoxText: RecognizeBoxText;
  private readonly correctBoxColors: CorrectBoxColors;
  private readonly recordOcrFailure = new RecordOcrFailure();
  private readonly recordColorFailure = new RecordColorFailure();

  public constructor(services: ArchiveServices) {
    this.recognizeBoxText = new RecognizeBoxText(services);
    this.correctBoxColors = new CorrectBoxColors(services);
  }

  public getFlowType(): string {
    return "DigitizationFlow";
  }

  public getSteps(): StepList<DigitizationRequest> {
    return StepList.startStep(this.startDigitization).otherSteps(
      this.recognizeBoxText, this.correctBoxColors, this.recordOcrFailure, this.recordColorFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [boxCountAttribute, stopRequested, ocrBoxesDone, ocrStatus, colorBoxesDone, colorStatus] };
  }

  /** Archivist action: both kinds finish the box in progress and start no other. Idempotent. */
  @rpc({ outputCodec: booleanCodec })
  public stopDigitization(context: Context): RPCResult<boolean> {
    stopRequested.set(context, true);
    return { output: true };
  }
}

export const digitizationAttributes = {
  boxCount: boxCountAttribute, stopRequested, ocrBoxesDone, ocrStatus, colorBoxesDone, colorStatus,
};

import { createHash } from "node:crypto";
import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  booleanCodec, goTo, goToMany, gracefulComplete, jsonCodec, rpc,
} from "@superdurable/dex";
import type {
  Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { BoxServices, SERVICE_TIMEOUT_MS, ServiceResponseError } from "./services.js";
import type { WorkKind } from "./services.js";

export interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
}

interface BoxLoop {
  readonly kind: WorkKind;
  readonly boxNumber: number;
  readonly cooldown: boolean;
}

export interface BranchProgress {
  readonly boxesDone: number;
  readonly status: "ready" | "processing" | "coolingDown" | "completed" | "stopped" | "failed";
  readonly inFlightBox?: number;
  readonly error?: string;
}

export function validateCollectionId(value: unknown): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || value.length > 256) {
    throw new TypeError("Collection ID must be a nonempty string of up to 256 characters without surrounding whitespace");
  }
  return value;
}

export function validateDigitization(value: unknown): DigitizationInput {
  if (typeof value !== "object" || value === null) throw new TypeError("Expected digitization input");
  const { collectionId, boxCount } = value as Partial<DigitizationInput>;
  if (typeof boxCount !== "number" || !Number.isInteger(boxCount) || boxCount < 1 || boxCount > 2000) {
    throw new RangeError("Box count must be an integer from 1 to 2000");
  }
  return { collectionId: validateCollectionId(collectionId), boxCount };
}

export function digitizationId(collectionId: string): string {
  return `archive-${createHash("sha256").update(collectionId).digest("hex")}`;
}

const digitizationCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode: validateDigitization,
});
const loopCodec = jsonCodec<BoxLoop>();
const progressCodec = jsonCodec<BranchProgress>();

export const collection = new Attribute("collection", digitizationCodec);
export const ocrProgress = new Attribute("ocr-progress", progressCodec);
export const colorProgress = new Attribute("color-progress", progressCodec);
export const stopRequested = new Attribute("stop-requested", booleanCodec);
const ocrStop = new Channel("ocr-stop", booleanCodec);
const colorStop = new Channel("color-stop", booleanCodec);
const COOLDOWN_MS = 60_000;
const ATTEMPT_TIMEOUT_MS = 23 * 60_000;

function setProgress(context: Context, kind: WorkKind, progress: BranchProgress): void {
  if (kind === "ocr") {
    ocrProgress.set(context, progress);
  } else {
    colorProgress.set(context, progress);
  }
}

// dex:group group-id:start group-label:"Digitization"
// dex:explanation text:"Start OCR and color correction independently."
class StartDigitization implements Step<DigitizationInput> {
  readonly inputCodec = digitizationCodec;

  getStepType(): string { return "StartDigitization"; }

  execute(context: Context, input: DigitizationInput): StepDecision {
    collection.set(context, input);
    ocrProgress.set(context, { boxesDone: 0, status: "ready" });
    colorProgress.set(context, { boxesDone: 0, status: "ready" });
    return goToMany(
      StepMovement.of(AdmitBox, { kind: "ocr", boxNumber: 1, cooldown: false }),
      StepMovement.of(AdmitBox, { kind: "colorCorrection", boxNumber: 1, cooldown: false }),
    );
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Wait for the service cooldown and admit the next box unless the archivist has stopped the digitization."
class AdmitBox implements Step<BoxLoop> {
  readonly inputCodec = loopCodec;

  getStepType(): string { return "AdmitBox"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [stopRequested.lock()] };
  }

  waitFor(context: Context, input: BoxLoop): Wait {
    if (!input.cooldown || stopRequested.get(context)) {
      return Wait.skipImmediately();
    }
    if (input.kind === "ocr") {
      return Wait.anyOf(ocrStop.forOne(), Timer.byDuration(COOLDOWN_MS, "ocr-cooldown"));
    }
    return Wait.anyOf(colorStop.forOne(), Timer.byDuration(COOLDOWN_MS, "color-cooldown"));
  }

  execute(context: Context, input: BoxLoop): StepDecision {
    const boxesDone = input.boxNumber - 1;
    if (stopRequested.get(context)) {
      setProgress(context, input.kind, { boxesDone, status: "stopped" });
      return gracefulComplete();
    }
    setProgress(context, input.kind, { boxesDone, status: "processing", inFlightBox: input.boxNumber });
    return goTo(ProcessBox, input);
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Process the admitted box with a stable service reference and checkpoint its completion."
class ProcessBox implements Step<BoxLoop> {
  readonly inputCodec = loopCodec;

  constructor(private readonly services?: BoxServices) {}

  getStepType(): string { return "ProcessBox"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: ATTEMPT_TIMEOUT_MS,
      heartbeatTimeoutMs: ATTEMPT_TIMEOUT_MS,
      executeDurability: "sync",
      executeRetry: { totalDurationMs: 4 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordBoxFailure),
    };
  }

  async execute(context: Context, input: BoxLoop): Promise<StepDecision> {
    const digitization = collection.get(context);
    if (!digitization || !this.services) throw new Error("Worker is missing digitization or service configuration");
    const { kind, boxNumber } = input;
    const reference = `${digitizationId(digitization.collectionId)}:${kind}:${boxNumber}`;

    try {
      await this.services.processBox(kind, digitization.collectionId, boxNumber, reference, context.cancellationSignal);
    } catch (error) {
      if (!(error instanceof ServiceResponseError)) throw error;

      if (error.status === 429) {
        setProgress(context, input.kind, { boxesDone: boxNumber - 1, status: "coolingDown" });
        return goTo(AdmitBox, { kind, boxNumber, cooldown: true });
      }
      if (error.status >= 400 && error.status < 500 && ![408, 409, 425].includes(error.status)) {
        setProgress(context, input.kind, { boxesDone: boxNumber - 1, status: "failed", error: error.message });
        return gracefulComplete();
      }
      throw error;
    }

    if (boxNumber === digitization.boxCount) {
      setProgress(context, input.kind, { boxesDone: boxNumber, status: "completed" });
      return gracefulComplete();
    }
    setProgress(context, input.kind, { boxesDone: boxNumber, status: "coolingDown" });
    return goTo(AdmitBox, { kind, boxNumber: boxNumber + 1, cooldown: true });
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Record the last confirmed count if service retries are exhausted."
class RecordBoxFailure implements Step<BoxLoop> {
  readonly inputCodec = loopCodec;

  getStepType(): string { return "RecordBoxFailure"; }

  execute(context: Context, input: BoxLoop): StepDecision {
    setProgress(context, input.kind, {
      boxesDone: input.boxNumber - 1,
      status: "failed",
      error: context.recoveryError?.detail ?? "Could not confirm the box result",
    });
    return gracefulComplete();
  }
}

export class ArchiveDigitization implements Flow<DigitizationInput> {
  private readonly startDigitization = new StartDigitization();
  private readonly admitBox = new AdmitBox();
  private readonly processBox: ProcessBox;
  private readonly recordBoxFailure = new RecordBoxFailure();

  constructor(services?: BoxServices) {
    this.processBox = new ProcessBox(services);
  }

  getFlowType(): string { return "ArchiveDigitization"; }

  getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.startDigitization).otherSteps(
      this.admitBox, this.processBox, this.recordBoxFailure,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [collection, ocrProgress, colorProgress, stopRequested],
      channels: [ocrStop, colorStop],
    };
  }

  @rpc({ outputCodec: booleanCodec, lockAttributes: [stopRequested.lock()] })
  requestStop(context: Context): RPCResult<boolean> {
    if (!stopRequested.get(context)) {
      stopRequested.set(context, true);
      ocrStop.publish(context, true);
      colorStop.publish(context, true);
    }
    return { output: true };
  }
}

import {
  Attribute, Channel, ExecuteFailure, Join, StepList, StepMovement, Timer, Wait,
  booleanCodec, forceFail, goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec,
  rpc, voidCodec,
  type Context, type Flow, type JoinRound, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { BOX_TIMEOUT_MS, type BoxServices, type ServiceKind } from "./services.js";

export const ARCHIVE_FLOW_ID = "city-archive-digitization";
export const PAUSE_MS = 60_000;

export interface Collection {
  readonly collectionId: string;
  readonly boxCount: number;
}

interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
  readonly waitBeforeFirstBox: boolean;
}

interface TrackInput {
  readonly kind: ServiceKind;
  readonly round: JoinRound;
  readonly pause: boolean;
}

type TrackPhase = "waiting" | "processing" | "completed" | "stopped" | "failed";

interface TrackProgress {
  readonly boxesDone: number;
  readonly phase: TrackPhase;
  readonly boxInProgress?: number;
  readonly error?: string;
}

interface TrackResult extends TrackProgress {
  readonly kind: ServiceKind;
}

export function parseCollection(value: unknown): Collection {
  if (typeof value !== "object" || value === null ||
      !("collectionId" in value) || typeof value.collectionId !== "string" ||
      value.collectionId.trim() === "" ||
      !("boxCount" in value) || typeof value.boxCount !== "number" ||
      !Number.isInteger(value.boxCount) || value.boxCount < 1 || value.boxCount > 2_000) {
    throw new TypeError("Use a nonempty collection ID and an integer box count from 1 to 2000");
  }
  return { collectionId: value.collectionId, boxCount: value.boxCount };
}

const collectionCodec = jsonCodec<Collection>({ typeName: "Collection", decode: parseCollection });
const inputCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode(value) {
    const collection = parseCollection(value);
    if (typeof (value as DigitizationInput).waitBeforeFirstBox !== "boolean") {
      throw new TypeError("waitBeforeFirstBox must be a boolean");
    }
    return { ...collection, waitBeforeFirstBox: (value as DigitizationInput).waitBeforeFirstBox };
  },
});
const progressCodec = jsonCodec<TrackProgress>({ typeName: "TrackProgress" });
const trackCodec = jsonCodec<TrackInput>({ typeName: "TrackInput" });

export const collection = new Attribute("collection", collectionCodec);
export const stopRequested = new Attribute("stop-requested", booleanCodec);
export const ocrProgress = new Attribute("ocr-progress", progressCodec);
export const colorProgress = new Attribute("color-progress", progressCodec);
export const initialProgress: TrackProgress = { boxesDone: 0, phase: "waiting" };

const ocrStop = new Channel("ocr-stop", voidCodec);
const colorStop = new Channel("color-stop", voidCodec);
const finished = new Join("tracks-finished", jsonCodec<TrackResult>({ typeName: "TrackResult" }));

function writeProgress(context: Context, kind: ServiceKind, value: TrackProgress): void {
  if (kind === "ocr") {
    ocrProgress.set(context, value);
  } else {
    colorProgress.set(context, value);
  }
}

function readProgress(context: Context, kind: ServiceKind): TrackProgress {
  const progress = kind === "ocr" ? ocrProgress.get(context) : colorProgress.get(context);
  if (!progress) throw new Error(`Missing progress for ${kind}`);
  return progress;
}

function readCollection(context: Context): Collection {
  const state = collection.get(context);
  if (!state) throw new Error("Missing collection");
  return state;
}

// dex:group group-id:start group-label:"Start digitization"
// dex:explanation text:"Start both tracks and begin waiting for their outcomes."
class StartDigitization implements Step<DigitizationInput> {
  readonly inputCodec = inputCodec;

  getStepType() { return "StartDigitization"; }

  execute(context: Context, input: DigitizationInput): StepDecision {
    return goToMany(...finished.fork(context, [
      (round) => StepMovement.of(AdmitBox, { kind: "ocr", pause: input.waitBeforeFirstBox, round }),
      (round) => StepMovement.of(AdmitBox, { kind: "color-correction", pause: input.waitBeforeFirstBox, round }),
    ], (round) => StepMovement.of(FinishDigitization, round)));
  }
}

// dex:group group-id:boxes group-label:"Process boxes"
// dex:explanation text:"Wait for the service cooldown, then admit a box if digitization is still open."
class AdmitBox implements Step<TrackInput> {
  readonly inputCodec = trackCodec;

  getStepType() { return "AdmitBox"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [stopRequested.lock()] };
  }

  waitFor(_context: Context, input: TrackInput): Wait {
    if (!input.pause) return Wait.skipImmediately();
    if (input.kind === "ocr") {
      return Wait.anyOf(ocrStop.forOne(), Timer.byDuration(PAUSE_MS, "service-cooldown"));
    }
    return Wait.anyOf(colorStop.forOne(), Timer.byDuration(PAUSE_MS, "service-cooldown"));
  }

  execute(context: Context, input: TrackInput): StepDecision {
    const { boxesDone } = readProgress(context, input.kind);
    if (stopRequested.get(context)) {
      const stopped = { boxesDone, phase: "stopped" } as const;
      writeProgress(context, input.kind, stopped);
      return finished.endBranch(context, input.round, { ...stopped, kind: input.kind });
    }
    writeProgress(context, input.kind, { boxesDone, phase: "processing", boxInProgress: boxesDone + 1 });
    return goTo(ProcessBox, input);
  }
}

// dex:group group-id:boxes group-label:"Process boxes"
// dex:explanation text:"Wait for the provider to finish the admitted box and commit the track's progress."
class ProcessBox implements Step<TrackInput> {
  readonly inputCodec = trackCodec;

  constructor(private readonly services: BoxServices | undefined) {}

  getStepType() { return "ProcessBox"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: BOX_TIMEOUT_MS + 60_000,
      heartbeatTimeoutMs: BOX_TIMEOUT_MS + 60_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 2 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordBoxFailure),
    };
  }

  async execute(context: Context, input: TrackInput): Promise<StepDecision> {
    const state = readCollection(context);
    const { boxInProgress } = readProgress(context, input.kind);
    if (boxInProgress === undefined) throw new Error("No box has been admitted");
    if (!this.services) throw new Error("Box services are not configured");
    await this.services.process(input.kind, state.collectionId, boxInProgress, context.cancellationSignal);

    if (boxInProgress === state.boxCount) {
      const completed = { boxesDone: boxInProgress, phase: "completed" } as const;
      writeProgress(context, input.kind, completed);
      return finished.endBranch(context, input.round, { ...completed, kind: input.kind });
    }
    writeProgress(context, input.kind, { boxesDone: boxInProgress, phase: "waiting" });
    return goTo(AdmitBox, { ...input, pause: true });
  }
}

// dex:group group-id:boxes group-label:"Process boxes"
// dex:explanation text:"Allow uncertain provider work to settle before recording the failed track."
class RecordBoxFailure implements Step<TrackInput> {
  readonly inputCodec = trackCodec;

  getStepType() { return "RecordBoxFailure"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(BOX_TIMEOUT_MS, "settle-provider-request"));
  }

  execute(context: Context, input: TrackInput): StepDecision {
    const failed = {
      boxesDone: readProgress(context, input.kind).boxesDone,
      phase: "failed",
      error: "The provider result could not be confirmed after retries",
    } as const;
    writeProgress(context, input.kind, failed);
    return finished.endBranch(context, input.round, { ...failed, kind: input.kind });
  }
}

// dex:group group-id:finish group-label:"Finish digitization"
// dex:explanation text:"Close the digitization once both tracks have reported their final outcomes."
class FinishDigitization implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;

  getStepType() { return "FinishDigitization"; }

  waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(finished.forAllBranches(round));
  }

  execute(context: Context, round: JoinRound): StepDecision {
    const results = finished.branchResults(context, round);
    if (results.some((result) => result.phase === "failed")) {
      return forceFail("One or more digitization tracks could not finish");
    }
    return gracefulComplete({ collection: readCollection(context), tracks: results });
  }
}

export class DigitizationFlow implements Flow<DigitizationInput> {
  private readonly start = new StartDigitization();
  private readonly admit = new AdmitBox();
  private readonly process: ProcessBox;
  private readonly failure = new RecordBoxFailure();
  private readonly finish = new FinishDigitization();

  constructor(services?: BoxServices) {
    this.process = new ProcessBox(services);
  }

  getFlowType() { return "DigitizationFlow"; }

  getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.start).otherSteps(this.admit, this.process, this.failure, this.finish);
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [collection, stopRequested, ocrProgress, colorProgress],
      channels: [ocrStop, colorStop, finished.channelMap],
    };
  }

  @rpc({ outputCodec: booleanCodec, lockAttributes: [stopRequested.lock()] })
  requestStop(context: Context): RPCResult<boolean> {
    if (!stopRequested.get(context)) {
      stopRequested.set(context, true);
      ocrStop.publish(context, undefined);
      colorStop.publish(context, undefined);
    }
    return { output: true };
  }
}

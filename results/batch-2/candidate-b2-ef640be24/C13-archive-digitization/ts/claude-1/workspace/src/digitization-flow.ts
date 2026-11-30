import {
  Attribute,
  ChannelMap,
  ExecuteFailure,
  Join,
  StepList,
  StepMovement,
  StepRef,
  Timer,
  Wait,
  doubleCodec,
  goTo,
  goToMany,
  gracefulComplete,
  joinRoundCodec,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { BoxServices, DigitizationKind } from "./services.js";

export const MAX_BOXES = 2000;
/** Business rule: pause between two boxes sent to the same service for the same customer. */
export const PAUSE_BETWEEN_BOXES_MS = 60_000;
/** A box takes 5-20 minutes; leave headroom. */
const BOX_TIMEOUT_MS = 40 * 60_000;
export const KINDS: readonly DigitizationKind[] = ["ocr", "color"];

export type KindStatus = "running" | "completed" | "stopped" | "failed";

export interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
}

interface BoxWork {
  readonly kind: DigitizationKind;
  readonly boxNumber: number; // zero-based box to process or to pause before
  readonly boxCount: number;
  readonly round: JoinRound;
}

export interface KindOutcome {
  readonly kind: DigitizationKind;
  readonly boxesDone: number;
  readonly status: KindStatus;
}

const digitizationInputCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode: (value) => {
    const v = value as Partial<DigitizationInput>;
    if (
      typeof v.collectionId !== "string" ||
      v.collectionId === "" ||
      !Number.isInteger(v.boxCount) ||
      (v.boxCount as number) < 0 ||
      (v.boxCount as number) > MAX_BOXES
    ) {
      throw new TypeError(`invalid DigitizationInput: need collectionId and 0..${MAX_BOXES} boxes`);
    }
    return { collectionId: v.collectionId, boxCount: v.boxCount as number };
  },
});

const boxWorkCodec = jsonCodec<BoxWork>({ typeName: "BoxWork" });
const kindOutcomeCodec = jsonCodec<KindOutcome>({ typeName: "KindOutcome" });

// Durable state, readable by archivists through the Client without a Worker.
export const totalBoxes = new Attribute("total-boxes", doubleCodec);
const ocrBoxesDone = new Attribute("ocr-boxes-done", doubleCodec);
const ocrStatus = new Attribute("ocr-status", stringCodec);
const colorBoxesDone = new Attribute("color-boxes-done", doubleCodec);
const colorStatus = new Attribute("color-status", stringCodec);
/** For Client reads only; Flow code writes through recordProgress. */
export const kindProgress = {
  ocr: { boxesDone: ocrBoxesDone, status: ocrStatus },
  color: { boxesDone: colorBoxesDone, status: colorStatus },
} as const;

function recordProgress(context: Context, kind: DigitizationKind, boxesDone: number, status: KindStatus): void {
  if (kind === "ocr") {
    ocrBoxesDone.set(context, boxesDone);
    ocrStatus.set(context, status);
  } else {
    colorBoxesDone.set(context, boxesDone);
    colorStatus.set(context, status);
  }
}

// One key per kind: each kind has its own consumer, so each receives a stop.
const stopSignals = new ChannelMap("stop-signals", stringCodec);
const kindsFinished = new Join("kinds-finished", kindOutcomeCodec);

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Records the box total and starts the OCR and color correction loops side by side."
class StartDigitization implements Step<DigitizationInput> {
  public readonly inputCodec = digitizationInputCodec;

  public getStepType(): string {
    return "StartDigitization";
  }

  public execute(context: Context, input: DigitizationInput): StepDecision {
    totalBoxes.set(context, input.boxCount);
    for (const kind of KINDS) {
      recordProgress(context, kind, 0, input.boxCount === 0 ? "completed" : "running");
    }
    if (input.boxCount === 0) {
      return gracefulComplete("no boxes");
    }
    return goToMany(
      ...kindsFinished.fork(
        context,
        KINDS.map((kind) => (round: JoinRound) =>
          StepMovement.of(ProcessBox, { kind, boxNumber: 0, boxCount: input.boxCount, round }),
        ),
        (round) => StepMovement.of(AwaitBothKinds, round),
      ),
    );
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Sends one box to its service, records it as done, then pauses or finishes the kind."
class ProcessBox implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;

  public constructor(private readonly services: BoxServices) {}

  public getStepType(): string {
    return "ProcessBox";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: BOX_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 5 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RecordKindFailure),
    };
  }

  public async execute(context: AsyncContext, work: BoxWork): Promise<StepDecision> {
    // Same key on every retry or replay of this box, so the service can dedupe.
    const idempotencyKey = `${context.flowId}:${work.kind}:${work.boxNumber}`;
    await this.services[work.kind].processBox(context.flowId, work.boxNumber, idempotencyKey, context.cancellationSignal);

    // Committed with the step result: after this a restart never redoes the box.
    const done = work.boxNumber + 1;
    if (done >= work.boxCount) {
      recordProgress(context, work.kind, done, "completed");
      return kindsFinished.endBranch(context, work.round, { kind: work.kind, boxesDone: done, status: "completed" });
    }
    recordProgress(context, work.kind, done, "running");
    return goTo(PauseBetweenBoxes, { ...work, boxNumber: done });
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Waits one minute before the next box, or ends the kind at once when an archivist stops it."
class PauseBetweenBoxes implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;

  public getStepType(): string {
    return "PauseBetweenBoxes";
  }

  public waitFor(_context: Context, work: BoxWork): Wait {
    return Wait.anyOf(
      stopSignals.forOne(work.kind),
      Timer.byDuration(PAUSE_BETWEEN_BOXES_MS, `pause-${work.kind}-${work.boxNumber}`),
    );
  }

  public execute(context: Context, work: BoxWork): StepDecision {
    // A stop that arrived while the box was running is already pending, so it wins here.
    if (stopSignals.results(context, work.kind).length > 0) {
      recordProgress(context, work.kind, work.boxNumber, "stopped");
      return kindsFinished.endBranch(context, work.round, { kind: work.kind, boxesDone: work.boxNumber, status: "stopped" });
    }
    return goTo(ProcessBox, work);
  }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Ends a kind as failed when its service keeps failing, without touching the other kind."
class RecordKindFailure implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;

  public getStepType(): string {
    return "RecordKindFailure";
  }

  public execute(context: Context, work: BoxWork): StepDecision {
    recordProgress(context, work.kind, work.boxNumber, "failed");
    return kindsFinished.endBranch(context, work.round, { kind: work.kind, boxesDone: work.boxNumber, status: "failed" });
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Closes the digitization once both kinds have finished or stopped."
class AwaitBothKinds implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;

  public getStepType(): string {
    return "AwaitBothKinds";
  }

  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(kindsFinished.forAllBranches(round));
  }

  public execute(context: Context, round: JoinRound): StepDecision {
    return gracefulComplete(kindsFinished.branchResults(context, round));
  }
}

export class DigitizationFlow implements Flow<DigitizationInput> {
  private readonly startDigitization = new StartDigitization();
  private readonly processBox: ProcessBox;
  private readonly pauseBetweenBoxes = new PauseBetweenBoxes();
  private readonly recordKindFailure = new RecordKindFailure();
  private readonly awaitBothKinds = new AwaitBothKinds();

  public constructor(services: BoxServices) {
    this.processBox = new ProcessBox(services);
  }

  public getFlowType(): string {
    return "DigitizationFlow";
  }

  public getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.startDigitization).otherSteps(
      this.processBox,
      this.pauseBetweenBoxes,
      this.recordKindFailure,
      this.awaitBothKinds,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        totalBoxes,
        ocrBoxesDone,
        ocrStatus,
        colorBoxesDone,
        colorStatus,
      ],
      channels: [stopSignals, kindsFinished],
    };
  }

  /** Each kind finishes the box in progress and starts no other. */
  @rpc()
  public stopDigitization(context: Context): void {
    for (const kind of KINDS) {
      stopSignals.publish(context, kind, "stop");
    }
  }
}

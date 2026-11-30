import {
  Attribute, AsyncContext, Channel, Context, ExecuteFailure, Timer, Wait, StepList, StepMovement,
  booleanCodec, deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, rpc,
  type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { processBox, type Kind } from "./services.js";

export const PAUSE_BETWEEN_BOXES_MS = 60_000;
const BOX_CALL_TIMEOUT_MS = 40 * 60_000; // documented maximum is 20 minutes per box

export interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
}

export type KindStatus = "running" | "completed" | "stopped";

/** What archivists see for one kind of work. */
export interface KindState {
  readonly done: number;
  readonly total: number;
  readonly status: KindStatus;
  readonly stoppedEarly: boolean;
  readonly stopReason?: "archivist" | "failure";
  readonly failure?: string;
}

export interface StopRequest {
  readonly kinds?: readonly Kind[];
}

interface BoxWork {
  readonly kind: Kind;
  readonly collectionId: string;
  readonly box: number; // next box to process, 0-based
  readonly total: number;
  readonly outcome?: "completed" | "stopped";
}

const kindStateCodec = jsonCodec<KindState>({
  typeName: "KindState",
  decode: (value) => value as KindState,
});
const stopRequestCodec = jsonCodec<StopRequest>({
  typeName: "StopRequest",
  decode: (value) => (value ?? {}) as StopRequest,
});
const inputCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode: (value) => {
    const v = value as Partial<DigitizationInput>;
    if (typeof v.collectionId !== "string" || !Number.isInteger(v.boxCount) || (v.boxCount as number) < 0) {
      throw new TypeError("invalid DigitizationInput");
    }
    return { collectionId: v.collectionId, boxCount: v.boxCount as number };
  },
});
const boxWorkCodec = jsonCodec<BoxWork>({
  typeName: "BoxWork",
  decode: (value) => value as BoxWork,
});

export const ocrState = new Attribute("ocr-state", kindStateCodec);
export const colorState = new Attribute("color-state", kindStateCodec);
const ocrStop = new Attribute("ocr-stop-requested", booleanCodec);
const colorStop = new Attribute("color-stop-requested", booleanCodec);
const ocrStopWake = new Channel("ocr-stop-wake", booleanCodec);
const colorStopWake = new Channel("color-stop-wake", booleanCodec);

interface KindDefs {
  readonly state: Attribute<KindState>;
  readonly stop: Attribute<boolean>;
  readonly wake: Channel<boolean>;
}
const DEFS: Readonly<Record<Kind, KindDefs>> = {
  ocr: { state: ocrState, stop: ocrStop, wake: ocrStopWake },
  color: { state: colorState, stop: colorStop, wake: colorStopWake },
};
export const KINDS: readonly Kind[] = ["ocr", "color"];

export function initialState(total: number): KindState {
  return { done: 0, total, status: "running", stoppedEarly: false };
}

/** dex:group/explanation directives are for the analyzer. */
// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts text recognition and color correction side by side."
class StartDigitization implements Step<DigitizationInput> {
  public readonly inputCodec = inputCodec;
  public constructor(
    private readonly ocr: () => Step<BoxWork>,
    private readonly color: () => Step<BoxWork>,
  ) {}

  public getStepType(): string {
    return "StartDigitization";
  }

  public execute(_context: Context, input: DigitizationInput): StepDecision {
    const first = (kind: Kind): BoxWork => ({ kind, collectionId: input.collectionId, box: 0, total: input.boxCount });
    return goToMany(
      StepMovement.of(this.ocr(), first("ocr")),
      StepMovement.of(this.color(), first("color")),
    );
  }
}

/** One box per execution, for one kind of work. Two instances share this class. */
// dex:group group-id:boxes group-label:"Boxes"
// dex:explanation text:"Processes one box with the service, pausing a minute between boxes."
class ProcessBoxes implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  private finish: () => Step<BoxWork> = () => {
    throw new Error("finish step not wired");
  };

  public constructor(
    private readonly kind: Kind,
    private readonly stepType: string,
    private readonly serviceUrl: string,
  ) {}

  public wire(finish: () => Step<BoxWork>): void {
    this.finish = finish;
  }

  public getStepType(): string {
    return this.stepType;
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: BOX_CALL_TIMEOUT_MS,
      heartbeatTimeoutMs: BOX_CALL_TIMEOUT_MS,
      // A retry of a box keeps the 1-minute spacing; the reference keeps it harmless.
      executeRetry: { initialIntervalMs: PAUSE_BETWEEN_BOXES_MS, backoffCoefficient: 2, maximumIntervalMs: 10 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(this.finish()),
    };
  }

  public waitFor(_context: Context, work: BoxWork): Wait {
    const wake = DEFS[this.kind].wake;
    if (work.box === 0) {
      return Wait.until(wake.atMost(1));
    }
    return Wait.anyOf(Timer.byDuration(PAUSE_BETWEEN_BOXES_MS, `${this.kind}-pause`), wake.forOne());
  }

  public async execute(context: AsyncContext, work: BoxWork): Promise<StepDecision> {
    const defs = DEFS[this.kind];
    if (work.box >= work.total) {
      return goTo(this.finish(), { ...work, outcome: "completed" });
    }
    if (defs.stop.get(context) === true) {
      return goTo(this.finish(), { ...work, outcome: "stopped" });
    }
    // Same reference on every retry, crash, or new run of this collection.
    const reference = `${context.flowId}:${this.kind}:${work.box}`;
    await processBox(this.serviceUrl, this.kind, reference, work.collectionId, work.box + 1, context.cancellationSignal);
    const done = work.box + 1;
    defs.state.set(context, { done, total: work.total, status: "running", stoppedEarly: false });
    return goTo(this, { ...work, box: done });
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Records how this kind ended; the Flow completes when both kinds have."
class FinishKind implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;

  public getStepType(): string {
    return "FinishKind";
  }

  public execute(context: Context, work: BoxWork): StepDecision {
    const defs = DEFS[work.kind];
    const previous = defs.state.get(context);
    const done = previous?.done ?? 0;
    const failed = context.recoveryError !== undefined;
    const completed = !failed && work.outcome === "completed";
    const state: KindState = completed
      ? { done, total: work.total, status: "completed", stoppedEarly: false }
      : {
          done,
          total: work.total,
          status: "stopped",
          stoppedEarly: true,
          stopReason: failed ? "failure" : "archivist",
          ...(failed ? { failure: String(context.recoveryError?.detail ?? "failed") } : {}),
        };
    defs.state.set(context, state);
    // Completes once the other kind's branch has also ended.
    return gracefulComplete();
  }
}

export class DigitizationFlow implements Flow<DigitizationInput> {
  private readonly ocrBoxes: ProcessBoxes;
  private readonly colorBoxes: ProcessBoxes;
  private readonly finishKind = new FinishKind();
  private readonly start: StartDigitization;

  public constructor(serviceUrl: string) {
    this.ocrBoxes = new ProcessBoxes("ocr", "ProcessOcrBoxes", serviceUrl);
    this.colorBoxes = new ProcessBoxes("color", "ProcessColorBoxes", serviceUrl);
    this.ocrBoxes.wire(() => this.finishKind);
    this.colorBoxes.wire(() => this.finishKind);
    this.start = new StartDigitization(() => this.ocrBoxes, () => this.colorBoxes);
  }

  public getFlowType(): string {
    return "DigitizationFlow";
  }

  public getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.start).otherSteps(this.ocrBoxes, this.colorBoxes, this.finishKind);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [ocrState, colorState, ocrStop, colorStop],
      channels: [ocrStopWake, colorStopWake],
    };
  }

  /** Stops the named kinds (default: both). A box in progress is finished first. */
  @rpc({ inputCodec: stopRequestCodec })
  public stopDigitization(context: Context, request: StopRequest): void {
    for (const kind of request?.kinds ?? KINDS) {
      const defs = DEFS[kind];
      if (defs.stop.get(context) === true) continue;
      defs.stop.set(context, true);
      defs.wake.publish(context, true);
    }
  }
}

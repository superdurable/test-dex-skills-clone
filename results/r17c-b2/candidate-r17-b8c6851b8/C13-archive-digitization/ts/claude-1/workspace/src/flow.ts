import {
  Attribute,
  ExecuteFailure,
  Flow,
  Timer,
  Wait,
  StepList,
  StepRef,
  StepMovement,
  booleanCodec,
  doubleCodec,
  stringCodec,
  deadEnd,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  type AsyncContext,
  type Context,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { BoxServices, Kind } from "./services.js";

export const MAX_BOXES = 2000;
export const KINDS: readonly Kind[] = ["ocr", "color-correction"];
export type KindState = "running" | "completed" | "stopped";

export interface DigitizationInput {
  readonly collectionId: string;
  readonly boxCount: number;
}
export interface BoxWork {
  readonly kind: Kind;
  readonly box: number;
  readonly total: number;
}
export interface KindEnd {
  readonly kind: Kind;
  readonly outcome: "completed" | "stopped";
  readonly note?: string;
}
export interface StopRequest {
  readonly kinds?: readonly Kind[];
}

const PAUSE_MS = 60_000; // service rule: 1 minute between two boxes from the same customer
const HOUR_MS = 60 * 60_000;

export const collectionIdAttr = new Attribute("collection-id", stringCodec);
export const totalBoxesAttr = new Attribute("total-boxes", doubleCodec);

interface KindAttrs {
  readonly done: Attribute<number>;
  readonly state: Attribute<string>;
  readonly stop: Attribute<boolean>;
  readonly note: Attribute<string>;
}
function attrsFor(kind: Kind): KindAttrs {
  return {
    done: new Attribute(`${kind}-boxes-done`, doubleCodec),
    state: new Attribute(`${kind}-state`, stringCodec),
    stop: new Attribute(`${kind}-stop-requested`, booleanCodec),
    note: new Attribute(`${kind}-note`, stringCodec),
  };
}
export const kindAttrs: Readonly<Record<Kind, KindAttrs>> = {
  ocr: attrsFor("ocr"),
  "color-correction": attrsFor("color-correction"),
};

const inputCodec = jsonCodec<DigitizationInput>({
  typeName: "DigitizationInput",
  decode: (v) => {
    const c = v as Partial<DigitizationInput>;
    if (typeof c.collectionId !== "string" || !c.collectionId || !Number.isInteger(c.boxCount) || c.boxCount! < 1 || c.boxCount! > MAX_BOXES) {
      throw new TypeError("invalid DigitizationInput");
    }
    return { collectionId: c.collectionId, boxCount: c.boxCount! };
  },
});
const boxWorkCodec = jsonCodec<BoxWork>({ typeName: "BoxWork" });
const kindEndCodec = jsonCodec<KindEnd>({ typeName: "KindEnd" });
const stopCodec = jsonCodec<StopRequest>({ typeName: "StopRequest" });

function finalizeKind(context: Context, end: KindEnd): StepDecision {
  // Runs under a lock on both state attributes, so concurrent finishers read each other's committed state.
  const a = kindAttrs[end.kind];
  a.state.set(context, end.outcome);
  if (end.note) a.note.set(context, end.note);
  const other = kindAttrs[end.kind === "ocr" ? "color-correction" : "ocr"];
  const otherState = other.state.get(context);
  if (otherState === "completed" || otherState === "stopped") {
    return gracefulComplete("finished");
  }
  return deadEnd();
}
const finalizeLocks = [kindAttrs.ocr.state.lock(), kindAttrs["color-correction"].state.lock()];

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Initializes progress and starts text recognition and color correction in parallel."
class StartDigitization implements Step<DigitizationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string {
    return "StartDigitization";
  }
  public execute(context: Context, input: DigitizationInput): StepDecision {
    collectionIdAttr.set(context, input.collectionId);
    totalBoxesAttr.set(context, input.boxCount);
    for (const kind of KINDS) {
      kindAttrs[kind].done.set(context, 0);
      kindAttrs[kind].state.set(context, "running");
    }
    return goToMany(
      StepMovement.of(new StepRef("ProcessOcrBox"), { kind: "ocr", box: 1, total: input.boxCount } as BoxWork),
      StepMovement.of(new StepRef("ProcessColorCorrectionBox"), { kind: "color-correction", box: 1, total: input.boxCount } as BoxWork),
    );
  }
}

/** One box of one kind: wait out the pause, then call the service. Loops to itself for the next box. */
class ProcessBox implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public constructor(
    private readonly kind: Kind,
    private readonly stepType: string,
    private readonly services: BoxServices,
  ) {}
  public getStepType(): string {
    return this.stepType;
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * HOUR_MS,
      heartbeatTimeoutMs: 2 * HOUR_MS, // a service call is silent for up to 20 minutes
      executeRetry: { totalDurationMs: 7 * 24 * HOUR_MS },
      executeFailure: ExecuteFailure.proceedTo(new StepRef(this.kind === "ocr" ? "FailOcr" : "FailColorCorrection")),
    };
  }
  public waitFor(context: Context, work: BoxWork): Wait {
    if (work.box === 1 || kindAttrs[work.kind].stop.get(context)) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(PAUSE_MS, `pause-${work.kind}-${work.box}`));
  }
  public async execute(context: AsyncContext, work: BoxWork): Promise<StepDecision> {
    const a = kindAttrs[work.kind];
    const end = new StepRef(this.kind === "ocr" ? "FinishOcr" : "FinishColorCorrection");
    if (a.stop.get(context)) {
      return goTo(end, { kind: work.kind, outcome: "stopped" } as KindEnd);
    }
    await this.services.processBox(
      work.kind,
      { reference: `${context.flowId}:${work.kind}:${work.box}`, collectionId: collectionIdAttr.get(context) ?? "", boxNumber: work.box },
      context.cancellationSignal,
    );
    a.done.set(context, work.box);
    if (work.box >= work.total) {
      return goTo(end, { kind: work.kind, outcome: "completed" } as KindEnd);
    }
    return goTo(new StepRef(this.stepType), { ...work, box: work.box + 1 });
  }
}

class FinishKind implements Step<KindEnd> {
  public readonly inputCodec = kindEndCodec;
  public constructor(private readonly stepType: string) {}
  public getStepType(): string {
    return this.stepType;
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: finalizeLocks };
  }
  public execute(context: Context, end: KindEnd): StepDecision {
    return finalizeKind(context, end);
  }
}

/** Failure route: the service kept failing for days; this kind stops early, with the reason recorded. */
class FailKind implements Step<BoxWork> {
  public readonly inputCodec = boxWorkCodec;
  public constructor(private readonly stepType: string) {}
  public getStepType(): string {
    return this.stepType;
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: finalizeLocks };
  }
  public execute(context: Context, work: BoxWork): StepDecision {
    return finalizeKind(context, {
      kind: work.kind,
      outcome: "stopped",
      note: `service failed at box ${work.box}: ${context.recoveryError?.detail ?? "unknown"}`,
    });
  }
}

export class DigitizationFlow implements Flow<DigitizationInput> {
  private readonly start = new StartDigitization();
  private readonly ocr: ProcessBox;
  private readonly cc: ProcessBox;
  private readonly others: Step<any>[];

  public constructor(services: BoxServices) {
    this.ocr = new ProcessBox("ocr", "ProcessOcrBox", services);
    this.cc = new ProcessBox("color-correction", "ProcessColorCorrectionBox", services);
    this.others = [
      this.ocr,
      this.cc,
      new FinishKind("FinishOcr"),
      new FinishKind("FinishColorCorrection"),
      new FailKind("FailOcr"),
      new FailKind("FailColorCorrection"),
    ];
  }

  public getFlowType(): string {
    return "DigitizationFlow";
  }

  public getSteps(): StepList<DigitizationInput> {
    return StepList.startStep(this.start).otherSteps(...this.others);
  }

  public getPersistenceSchema(): PersistenceSchema {
    const attributes: Attribute<any>[] = [collectionIdAttr, totalBoxesAttr];
    for (const k of KINDS) attributes.push(kindAttrs[k].done, kindAttrs[k].state, kindAttrs[k].stop, kindAttrs[k].note);
    return { attributes };
  }

  /** Stop all kinds (default) or only the named ones. Each kind finishes its current box and starts no other. */
  @rpc({ inputCodec: stopCodec, outputCodec: booleanCodec })
  public stopDigitization(context: Context, request: StopRequest): { output: boolean } {
    for (const kind of request.kinds?.length ? request.kinds : KINDS) {
      kindAttrs[kind].stop.set(context, true);
    }
    return { output: true };
  }
}

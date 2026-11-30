import {
  Attribute,
  Channel,
  StepList,
  StepMovement,
  StepRef,
  Timer,
  Wait,
  declareRPCMethod,
  forceComplete,
  goTo,
  goToMany,
  deadEnd,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  voidCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { FIELDWORK_MAX_DURATION_MS, fieldworkOutcomeCodec, type FieldworkOutcome } from "./fieldwork-flow.js";

export const MIN_PANELS = 2;
export const MAX_PANELS = 500;
/** Backstop: one day after the 30-day fieldwork limit every fieldwork has certainly ended. */
const RECONCILE_AFTER_MS = FIELDWORK_MAX_DURATION_MS + 24 * 60 * 60_000;
const BATCH = 25;

export type StudyKind = "full" | "quick";

export interface StudyInput {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: StudyKind;
  readonly panels: readonly string[];
}

export interface PlannedFieldwork {
  readonly panelId: string;
  readonly fieldworkNumber: string;
}

/** One line of a full study's report. */
export interface PanelResult {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  readonly responseCount?: number;
  /** Set when the fieldwork failed (or was stopped by someone else). */
  readonly failure?: string;
}

export type StudyReport =
  | { readonly kind: "full"; readonly studyNumber: string; readonly panels: readonly PanelResult[] }
  | {
      readonly kind: "quick";
      readonly studyNumber: string;
      readonly endedPanels: readonly PanelResult[];
      readonly stoppedFieldworkNumbers: readonly string[];
    };

export type StudyStatus = "starting" | "running" | "closed" | "rejected";

/** What the study needs from the fieldwork side. Implemented outside the Flow with the Client. */
export interface FieldworkGateway {
  start(studyFlowId: string, fieldworkNumber: string, panelId: string): Promise<void>;
  /** Stops a running fieldwork. Resolves `stopped` when this call stopped it, else its final outcome. */
  stop(fieldworkNumber: string, panelId: string): Promise<"stopped" | FieldworkOutcome>;
  /** Final outcome of a fieldwork, or undefined while it still runs. */
  findOutcome(fieldworkNumber: string, panelId: string): Promise<FieldworkOutcome | undefined>;
}

type StudyEvent =
  | { readonly kind: "ended"; readonly outcome: FieldworkOutcome }
  | { readonly kind: "deadline" };

const studyEventCodec = jsonCodec<StudyEvent>();
const studyInputCodec = jsonCodec<StudyInput>({
  typeName: "StudyInput",
  decode: (value) => value as StudyInput,
});

const studyStatus = new Attribute("study-status", stringCodec);
const studyRejection = new Attribute("study-rejection", stringCodec);
const studyPlan = new Attribute("study-plan", jsonCodec<{ kind: StudyKind; studyNumber: string; fieldworks: PlannedFieldwork[] }>());
/** Outcomes by fieldwork number. At most 500 entries, written by one Step only. */
const studyOutcomes = new Attribute("study-outcomes", jsonCodec<Record<string, FieldworkOutcome>>());
const studyReport = new Attribute("study-report", jsonCodec<StudyReport>());
const fieldworkEvents = new Channel("fieldwork-events", studyEventCodec);

export const studyReads = { studyStatus, studyRejection, studyPlan, studyOutcomes, studyReport };

function fieldworkNumberFor(studyNumber: string, index: number): string {
  return `${studyNumber}-FW${String(index + 1).padStart(3, "0")}`;
}

function validate(input: StudyInput): string | undefined {
  if (!input.studyNumber) return "study number is required";
  if (!input.questionnaire) return "questionnaire is required";
  if (input.kind !== "full" && input.kind !== "quick") return "kind must be full or quick";
  if (!Array.isArray(input.panels) || input.panels.length < MIN_PANELS || input.panels.length > MAX_PANELS) {
    return `a study needs ${MIN_PANELS} to ${MAX_PANELS} panels`;
  }
  if (input.panels.some((p) => typeof p !== "string" || p === "")) return "panel ids must be non-empty";
  if (new Set(input.panels).size !== input.panels.length) return "panel ids must be unique";
  return undefined;
}

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) {
    results.push(...(await Promise.all(items.slice(i, i + BATCH).map(work))));
  }
  return results;
}

function toPanelResult(outcome: FieldworkOutcome): PanelResult {
  if (outcome.status === "completed") {
    return { panelId: outcome.panelId, fieldworkNumber: outcome.fieldworkNumber, responseCount: outcome.responseCount };
  }
  return {
    panelId: outcome.panelId,
    fieldworkNumber: outcome.fieldworkNumber,
    failure: outcome.failure ?? "fieldwork was stopped",
  };
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Validate the study and start fieldwork on every panel."
class StartFieldworkOnAllPanels implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;

  public constructor(
    private readonly gateway: () => FieldworkGateway,
    private readonly collectOutcomes: () => Step<void>,
    private readonly reconcileDeadline: () => Step<void>,
  ) {}

  public getStepType(): string {
    return "StartFieldworkOnAllPanels";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10 * 60_000, executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: Context, input: StudyInput): Promise<StepDecision> {
    const rejection = validate(input);
    if (rejection !== undefined) {
      studyStatus.set(context, "rejected");
      studyRejection.set(context, rejection);
      return gracefulComplete({ rejected: rejection });
    }
    const fieldworks = input.panels.map((panelId, index) => ({ panelId, fieldworkNumber: fieldworkNumberFor(input.studyNumber, index) }));
    studyPlan.set(context, { kind: input.kind, studyNumber: input.studyNumber, fieldworks });
    studyOutcomes.set(context, {});
    studyStatus.set(context, "running");
    // Starts are idempotent (stable Flow ID and request ID), so a retry of this Step is safe.
    await inBatches(fieldworks, (f) => this.gateway().start(context.flowId, f.fieldworkNumber, f.panelId));
    return goToMany(
      StepMovement.of(this.collectOutcomes(), undefined),
      StepMovement.of(this.reconcileDeadline(), undefined),
    );
  }
}

// dex:group group-id:collect group-label:"Collect"
// dex:explanation text:"Absorb ended fieldworks and close the study when its rule is met."
class CollectOutcomes implements Step<void> {
  public readonly inputCodec = voidCodec;

  public constructor(private readonly gateway: () => FieldworkGateway) {}

  public getStepType(): string {
    return "CollectOutcomes";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10 * 60_000, executeRetry: { maximumAttempts: 5 } };
  }

  public waitFor(): Wait {
    return Wait.until(fieldworkEvents.atLeast(1));
  }

  public async execute(context: Context): Promise<StepDecision> {
    const plan = studyPlan.get(context)!;
    const known = new Set(plan.fieldworks.map((f) => f.fieldworkNumber));
    const outcomes: Record<string, FieldworkOutcome> = { ...(studyOutcomes.get(context) ?? {}) };
    let deadlineReached = false;
    for (const event of fieldworkEvents.results(context)) {
      if (event.kind === "deadline") {
        deadlineReached = true;
      } else if (known.has(event.outcome.fieldworkNumber) && outcomes[event.outcome.fieldworkNumber] === undefined) {
        outcomes[event.outcome.fieldworkNumber] = event.outcome; // first report wins; duplicates are ignored
      }
    }

    if (deadlineReached) {
      // Backstop for fieldworks that ended without telling us (for example stopped by another team).
      const unresolved = plan.fieldworks.filter((f) => outcomes[f.fieldworkNumber] === undefined);
      await inBatches(unresolved, async (f) => {
        outcomes[f.fieldworkNumber] =
          (await this.gateway().findOutcome(f.fieldworkNumber, f.panelId)) ??
          { fieldworkNumber: f.fieldworkNumber, panelId: f.panelId, status: "failed", failure: "no result by the study deadline" };
      });
    }

    const needed = plan.kind === "full" ? plan.fieldworks.length : Math.ceil(plan.fieldworks.length / 2);
    const ended = Object.keys(outcomes).length;
    studyOutcomes.set(context, outcomes);
    if (ended < needed) {
      return goTo(new StepRef("CollectOutcomes"), undefined);
    }

    if (plan.kind === "full") {
      studyReport.set(context, {
        kind: "full",
        studyNumber: plan.studyNumber,
        panels: plan.fieldworks.map((f) => toPanelResult(outcomes[f.fieldworkNumber]!)),
      });
    } else {
      // Quick study: stop every fieldwork still going so it stops paying respondents.
      const stopped = new Set<string>();
      const stillRunning = plan.fieldworks.filter((f) => outcomes[f.fieldworkNumber] === undefined);
      await inBatches(stillRunning, async (f) => {
        const result = await this.gateway().stop(f.fieldworkNumber, f.panelId);
        if (result === "stopped") {
          stopped.add(f.fieldworkNumber);
        } else {
          outcomes[f.fieldworkNumber] = result; // it ended on its own just before the stop
        }
      });
      for (const outcome of Object.values(outcomes)) {
        if (outcome.status === "stopped") stopped.add(outcome.fieldworkNumber);
      }
      const endedPanels = plan.fieldworks
        .filter((f) => outcomes[f.fieldworkNumber] !== undefined && outcomes[f.fieldworkNumber]!.status !== "stopped")
        .map((f) => toPanelResult(outcomes[f.fieldworkNumber]!));
      studyOutcomes.set(context, outcomes);
      studyReport.set(context, {
        kind: "quick",
        studyNumber: plan.studyNumber,
        endedPanels,
        stoppedFieldworkNumbers: plan.fieldworks.map((f) => f.fieldworkNumber).filter((n) => stopped.has(n)),
      });
    }
    studyStatus.set(context, "closed");
    // forceComplete also cancels the waiting ReconcileDeadline Step.
    return forceComplete(plan.studyNumber);
  }
}

// dex:group group-id:collect group-label:"Collect"
// dex:explanation text:"After the fieldwork limit plus one day, ask Collect to reconcile silent fieldworks."
class ReconcileDeadline implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "ReconcileDeadline";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(RECONCILE_AFTER_MS, "fieldwork-limit-reconcile"));
  }

  public execute(context: Context): StepDecision {
    fieldworkEvents.publish(context, { kind: "deadline" });
    return deadEnd();
  }
}

/** One study over 2 to 500 panels. Its Flow ID is `study-<studyNumber>`. */
export class StudyFlow implements Flow<StudyInput> {
  private readonly collectOutcomes: CollectOutcomes;
  private readonly reconcileDeadline = new ReconcileDeadline();
  private readonly startFieldworkOnAllPanels: StartFieldworkOnAllPanels;

  public constructor(gateway: () => FieldworkGateway) {
    this.collectOutcomes = new CollectOutcomes(gateway);
    this.startFieldworkOnAllPanels = new StartFieldworkOnAllPanels(gateway, () => this.collectOutcomes, () => this.reconcileDeadline);
  }

  public getFlowType(): string {
    return "StudyFlow";
  }

  public getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.startFieldworkOnAllPanels).otherSteps(this.collectOutcomes, this.reconcileDeadline);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [studyStatus, studyRejection, studyPlan, studyOutcomes, studyReport],
      channels: [fieldworkEvents],
    };
  }

  /** Called by a fieldwork when it ends. Only publishes; CollectOutcomes applies it. */
  public recordFieldworkEnded(context: Context, outcome: FieldworkOutcome): RPCResult<void> {
    fieldworkEvents.publish(context, { kind: "ended", outcome });
    return { output: undefined };
  }
}

declareRPCMethod(StudyFlow, "recordFieldworkEnded", { inputCodec: fieldworkOutcomeCodec, outputCodec: voidCodec });

export function studyFlowId(studyNumber: string): string {
  return `study-${studyNumber}`;
}

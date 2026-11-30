import {
  Attribute, Client, Flow, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, StepList, Timer, Wait,
  goTo, gracefulComplete, jsonCodec,
  type AsyncContext, type Context, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { admitFieldwork, readFieldwork } from "./fieldwork-client.js";
import type { FieldworkFlow, FieldworkOutcome } from "./fieldwork.js";

export interface StudyRequest {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: "full" | "quick";
  readonly panels: readonly string[];
}

export interface PanelRecord {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  readonly admitted: boolean;
  readonly notAdmittedReason?: string;
  readonly runId?: string;
  readonly outcome?: FieldworkOutcome;
  readonly stopRequested?: boolean;
}

export interface StudyState {
  readonly phase: "admitting" | "monitoring" | "stopping" | "closed";
  readonly panels: readonly PanelRecord[];
}

export interface EndedPanel {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  readonly responseCount?: number;
  readonly failed?: boolean;
  readonly stopped?: boolean;
  readonly reason?: string;
}

export interface StudyReport {
  readonly studyNumber: string;
  readonly kind: "full" | "quick";
  readonly ended: readonly EndedPanel[];
  /** Quick studies: fieldwork numbers this study stopped because the study closed. */
  readonly stoppedFieldwork: readonly string[];
  readonly notAdmitted: readonly { readonly panelId: string; readonly fieldworkNumber: string; readonly reason: string }[];
}

interface MonitorInput {
  readonly request: StudyRequest;
  readonly intervalMs: number;
}

export const MIN_PANELS = 2;
export const MAX_PANELS = 500;
const FIRST_POLL_MS = 2_000;
const MAX_POLL_MS = 60_000;
const BATCH = 25;

export const studyState = new Attribute("study-state", jsonCodec<StudyState>());
export const studyReport = new Attribute("study-report", jsonCodec<StudyReport>());

const requestCodec = jsonCodec<StudyRequest>();
const monitorCodec = jsonCodec<MonitorInput>();

export function fieldworkNumberFor(studyNumber: string, panelId: string): string {
  return `FW-${studyNumber}-${panelId}`;
}

export function validateStudy(request: StudyRequest): void {
  if (!request.studyNumber || !request.questionnaire) throw new Error("studyNumber and questionnaire are required");
  if (request.kind !== "full" && request.kind !== "quick") throw new Error("kind must be full or quick");
  if (!Array.isArray(request.panels) || request.panels.length < MIN_PANELS || request.panels.length > MAX_PANELS) {
    throw new Error(`a study needs ${MIN_PANELS} to ${MAX_PANELS} panels`);
  }
  if (new Set(request.panels).size !== request.panels.length || request.panels.some((p) => !p)) {
    throw new Error("panels must be non-empty and unique");
  }
}

const longRetry: StepOptions = { executeRetry: { totalDurationMs: 40 * 24 * 60 * 60 * 1000 } };

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) {
    results.push(...(await Promise.all(items.slice(i, i + BATCH).map(work))));
  }
  return results;
}

function replace(panels: readonly PanelRecord[], updates: ReadonlyMap<string, PanelRecord>): PanelRecord[] {
  return panels.map((p) => updates.get(p.fieldworkNumber) ?? p);
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Tries to start fieldwork on every panel and records which panels were admitted."
class AdmitPanels implements Step<StudyRequest> {
  public readonly inputCodec = requestCodec;
  public constructor(private readonly deps: StudyDeps) {}
  public getStepType(): string {
    return "AdmitPanels";
  }
  public getStepOptions(): StepOptions {
    return longRetry;
  }
  public async execute(context: AsyncContext, request: StudyRequest): Promise<StepDecision> {
    const { client, fieldwork } = this.deps();
    const panels = await inBatches(request.panels, async (panelId): Promise<PanelRecord> => {
      const fieldworkNumber = fieldworkNumberFor(request.studyNumber, panelId);
      const admission = await admitFieldwork(
        client, fieldwork,
        { fieldworkNumber, panelId, questionnaire: request.questionnaire },
        `study:${request.studyNumber}:${fieldworkNumber}`,
      );
      return admission.admitted
        ? { panelId, fieldworkNumber, admitted: true, runId: admission.runId }
        : { panelId, fieldworkNumber, admitted: false, notAdmittedReason: admission.reason };
    });
    studyState.set(context, { phase: "monitoring", panels });
    return goTo(MonitorFieldwork, { request, intervalMs: FIRST_POLL_MS });
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Reads the admitted fieldwork, stops the rest once a quick study has enough, and closes when none is left."
class MonitorFieldwork implements Step<MonitorInput> {
  public readonly inputCodec = monitorCodec;
  public constructor(private readonly deps: StudyDeps) {}
  public getStepType(): string {
    return "MonitorFieldwork";
  }
  public getStepOptions(): StepOptions {
    return longRetry;
  }
  public waitFor(_context: Context, input: MonitorInput): Wait {
    return Wait.until(Timer.byDuration(input.intervalMs, "poll-fieldwork"));
  }
  public async execute(context: AsyncContext, input: MonitorInput): Promise<StepDecision> {
    const { client, fieldwork } = this.deps();
    const request = input.request;
    const state = studyState.get(context);
    if (!state) throw new Error("study state missing");

    // 1. Learn how each still-open admitted fieldwork stands, by the run this study claimed.
    const open = state.panels.filter((p) => p.admitted && !p.outcome);
    const updates = new Map<string, PanelRecord>();
    await inBatches(open, async (p) => {
      let outcome: FieldworkOutcome | undefined;
      try {
        const run = await readFieldwork(client, p.fieldworkNumber, p.runId);
        outcome = run.outcome;
      } catch (error) {
        if (!(error instanceof FlowNotFoundError)) throw error;
        outcome = { status: "failed", reason: "fieldwork run is no longer available" };
      }
      if (outcome) updates.set(p.fieldworkNumber, { ...p, outcome });
    });
    let panels = replace(state.panels, updates);
    let phase = state.phase;

    // 2. A quick study that has enough ended fieldwork stops the rest, exactly once per fieldwork.
    const admitted = panels.filter((p) => p.admitted);
    const ended = admitted.filter((p) => p.outcome).length;
    if (request.kind === "quick" && phase === "monitoring") {
      const needed = Math.min(Math.ceil(request.panels.length / 2), admitted.length);
      if (ended >= needed && ended < admitted.length) {
        phase = "stopping";
        const stopUpdates = new Map<string, PanelRecord>();
        await inBatches(admitted.filter((p) => !p.outcome), async (p) => {
          try {
            await client.invokeRPCWithOptions(
              fieldwork.requestStop, p.fieldworkNumber, `quick study ${request.studyNumber} closed`,
              { requestId: `study-stop:${request.studyNumber}:${p.fieldworkNumber}` }, p.runId,
            );
          } catch (error) {
            // The fieldwork run already closed; the next read records its outcome.
            if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError || error instanceof FlowClosingError)) throw error;
          }
          stopUpdates.set(p.fieldworkNumber, { ...p, stopRequested: true });
        });
        panels = replace(panels, stopUpdates);
      }
    }

    const stillOpen = panels.some((p) => p.admitted && !p.outcome);
    if (!stillOpen) {
      studyState.set(context, { phase: "closed", panels });
      return goTo(CloseStudy, request);
    }
    studyState.set(context, { phase, panels });
    const progressed = updates.size > 0 || phase !== state.phase;
    const next = progressed ? FIRST_POLL_MS : Math.min(Math.ceil((input.intervalMs * 1.5) / 1000) * 1000, MAX_POLL_MS);
    return goTo(MonitorFieldwork, { request, intervalMs: phase === "stopping" ? FIRST_POLL_MS : next });
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Builds the report and closes the study."
class CloseStudy implements Step<StudyRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "CloseStudy";
  }
  public execute(context: Context, request: StudyRequest): StepDecision {
    const state = studyState.get(context);
    if (!state) throw new Error("study state missing");
    const ended: EndedPanel[] = [];
    const stoppedFieldwork: string[] = [];
    for (const p of state.panels) {
      if (!p.admitted || !p.outcome) continue;
      if (p.stopRequested && p.outcome.status === "stopped") {
        stoppedFieldwork.push(p.fieldworkNumber);
        continue;
      }
      const o = p.outcome;
      ended.push({
        panelId: p.panelId, fieldworkNumber: p.fieldworkNumber,
        ...(o.status === "completed" ? { responseCount: o.responseCount } : {}),
        ...(o.status === "failed" ? { failed: true, reason: o.reason } : {}),
        ...(o.status === "stopped" ? { stopped: true, reason: o.reason } : {}),
      });
    }
    const report: StudyReport = {
      studyNumber: request.studyNumber, kind: request.kind, ended, stoppedFieldwork,
      notAdmitted: state.panels.filter((p) => !p.admitted).map((p) => ({
        panelId: p.panelId, fieldworkNumber: p.fieldworkNumber, reason: p.notAdmittedReason ?? "not admitted",
      })),
    };
    studyReport.set(context, report);
    return gracefulComplete(report);
  }
}

export type StudyDeps = () => { client: Client; fieldwork: FieldworkFlow };

/** One survey study. The Flow ID is the study number. */
export class StudyFlow implements Flow<StudyRequest> {
  private readonly admitPanels: AdmitPanels;
  private readonly monitorFieldwork: MonitorFieldwork;
  private readonly closeStudy = new CloseStudy();

  public constructor(deps: StudyDeps) {
    this.admitPanels = new AdmitPanels(deps);
    this.monitorFieldwork = new MonitorFieldwork(deps);
  }
  public getFlowType(): string {
    return "StudyFlow";
  }
  public getSteps(): StepList<StudyRequest> {
    return StepList.startStep(this.admitPanels).otherSteps(this.monitorFieldwork, this.closeStudy);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [studyState, studyReport] };
  }
}

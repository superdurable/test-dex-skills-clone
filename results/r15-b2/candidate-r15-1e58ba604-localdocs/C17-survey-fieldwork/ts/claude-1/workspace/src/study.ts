import {
  Attribute, Channel, StepList, Timer, Wait, gracefulComplete, goTo, stringCodec, declareRPCMethod,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  fieldworkNumberFor, outcomeCodec, reportCodec, resultsCodec, runsCodec, stringListCodec, studyInputCodec,
  type FieldworkOutcome, type ReportEntry, type StudyInput, type StudyReport,
} from "./types.js";

export const studyStatus = new Attribute("study-status", stringCodec);
export const studyRuns = new Attribute("study-runs", runsCodec);
export const studyResults = new Attribute("study-results", resultsCodec);
export const studyStopped = new Attribute("study-stopped", stringListCodec);
export const studyReport = new Attribute("study-report", reportCodec);
const fieldworkReports = new Channel("fieldwork-reports", outcomeCodec);

/** What the study needs from the fieldwork jobs; implemented over the Dex Client. */
export interface FieldworkGateway {
  /** Starts (or joins) the fieldwork job for a panel; returns the run ID the study tracks. */
  start(studyFlowId: string, input: StudyInput, panelId: string): Promise<string>;
  /** Ensures payments end and records the stop in the fieldwork job. */
  stop(fieldworkNumber: string): Promise<void>;
  /** The outcome if the tracked run has ended, otherwise undefined. */
  outcome(fieldworkNumber: string, panelId: string, runId: string | undefined): Promise<FieldworkOutcome | undefined>;
}

const RECONCILE_SECONDS = 60;
const CONCURRENCY = 16;

async function pool<T>(items: readonly T[], work: (item: T) => Promise<void>, beat?: () => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
      if (beat) await beat();
    }
  });
  await Promise.all(runners);
}

const needed = (input: StudyInput): number => (input.kind === "full" ? input.panels.length : Math.ceil(input.panels.length / 2));

class StartAllFieldwork implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;
  public constructor(private readonly gateway: FieldworkGateway) {}
  public getStepType(): string { return "StartAllFieldwork"; }
  public getStepOptions() { return { heartbeatTimeoutMs: 120_000 }; }
  public async execute(context: AsyncContext, input: StudyInput): Promise<StepDecision> {
    const runs: Record<string, string> = {};
    await pool(input.panels, async (panelId) => {
      runs[panelId] = await this.gateway.start(context.flowId, input, panelId);
    }, async () => { await context.recordHeartbeat(null); });
    studyRuns.set(context, runs);
    studyResults.set(context, {});
    studyStatus.set(context, "running");
    return goTo(TrackFieldwork, input);
  }
}

class TrackFieldwork implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;
  public constructor(private readonly gateway: FieldworkGateway) {}
  public getStepType(): string { return "TrackFieldwork"; }
  public getStepOptions() { return { heartbeatTimeoutMs: 120_000 }; }
  public waitFor(_context: Context, _input: StudyInput): Wait {
    return Wait.anyOf(fieldworkReports.atLeast(1, "reports"), Timer.byDuration(RECONCILE_SECONDS * 1000, "reconcile"));
  }
  public async execute(context: AsyncContext, input: StudyInput): Promise<StepDecision> {
    const results = { ...(studyResults.get(context) ?? {}) };
    const runs = studyRuns.get(context) ?? {};
    for (const report of fieldworkReports.results(context)) {
      if (input.panels.includes(report.panelId) && !results[report.panelId]) results[report.panelId] = report;
    }
    if (context.hasTimerFired()) {
      // Reconcile from each tracked job's own status: a report alone is never enough.
      const pending = input.panels.filter((p) => !results[p]);
      await pool(pending, async (panelId) => {
        const outcome = await this.gateway.outcome(fieldworkNumberFor(input.studyNumber, panelId), panelId, runs[panelId]);
        if (outcome) results[panelId] = outcome;
      }, async () => { await context.recordHeartbeat(null); });
    }
    studyResults.set(context, results);
    const ended = Object.keys(results).length;
    if (ended >= needed(input)) {
      return input.kind === "full" ? goTo(CloseStudy, input) : goTo(StopRemaining, input);
    }
    return goTo(TrackFieldwork, input);
  }
}

class StopRemaining implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;
  public constructor(private readonly gateway: FieldworkGateway) {}
  public getStepType(): string { return "StopRemaining"; }
  public getStepOptions() { return { heartbeatTimeoutMs: 120_000 }; }
  public async execute(context: AsyncContext, input: StudyInput): Promise<StepDecision> {
    studyStatus.set(context, "stopping");
    const results = studyResults.get(context) ?? {};
    const toStop = input.panels.filter((p) => !results[p]);
    await pool(toStop, async (panelId) => {
      await this.gateway.stop(fieldworkNumberFor(input.studyNumber, panelId));
    }, async () => { await context.recordHeartbeat(null); });
    studyStopped.set(context, toStop.map((p) => fieldworkNumberFor(input.studyNumber, p)));
    return goTo(CloseStudy, input);
  }
}

class CloseStudy implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;
  public getStepType(): string { return "CloseStudy"; }
  public execute(context: Context, input: StudyInput): StepDecision {
    const results = studyResults.get(context) ?? {};
    const stopped = input.kind === "quick" ? studyStopped.get(context) ?? [] : [];
    const panels: ReportEntry[] = input.panels.filter((p) => results[p]).map((p) => {
      const r = results[p]!;
      return { panelId: p, fieldworkNumber: fieldworkNumberFor(input.studyNumber, p), status: r.status, responseCount: r.responseCount };
    });
    const report: StudyReport = { studyNumber: input.studyNumber, kind: input.kind, panels, stoppedFieldwork: stopped };
    studyReport.set(context, report);
    studyStatus.set(context, "closed");
    return gracefulComplete(report);
  }
}

export class StudyFlow implements Flow<StudyInput> {
  private readonly startAll: StartAllFieldwork;
  private readonly track: TrackFieldwork;
  private readonly stopRemaining: StopRemaining;
  private readonly close = new CloseStudy();
  public constructor(gateway: FieldworkGateway) {
    this.startAll = new StartAllFieldwork(gateway);
    this.track = new TrackFieldwork(gateway);
    this.stopRemaining = new StopRemaining(gateway);
  }
  public getFlowType(): string { return "StudyFlow"; }
  public getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.startAll).otherSteps(this.track, this.stopRemaining, this.close);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [studyStatus, studyRuns, studyResults, studyStopped, studyReport], channels: [fieldworkReports] };
  }
  /** Fast path used by fieldwork jobs to report that they ended. */
  public reportFieldwork(context: Context, outcome: FieldworkOutcome): void {
    fieldworkReports.publish(context, outcome);
  }
}
declareRPCMethod(StudyFlow, "reportFieldwork", { inputCodec: outcomeCodec });

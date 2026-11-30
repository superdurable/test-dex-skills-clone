import {
  Attribute,
  Client,
  StepList,
  StepRef,
  Timer,
  Wait,
  gracefulComplete,
  goTo,
  jsonCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { FieldworkFlow, FieldworkOutcome } from "./fieldwork-flow.js";
import { readFieldwork, requestStop, startOrJoinFieldwork } from "./fieldwork-start.js";

export interface StudyInput {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: "full" | "quick";
  readonly panels: readonly string[];
}

export interface PanelRecord {
  panelId: string;
  fieldworkNumber: string;
  admitted: boolean;
  /** Why the panel was not admitted. */
  reason?: string;
  runId?: string;
  /** The study asked this fieldwork to stop (quick study closing). */
  stopRequested?: boolean;
  outcome?: FieldworkOutcome;
}

export interface StudyReport {
  studyNumber: string;
  kind: "full" | "quick";
  /** Full study: one line per admitted panel. */
  results?: { panelId: string; fieldworkNumber: string; responseCount?: number; failed?: true; detail?: string }[];
  /** Quick study: the panels whose fieldwork ended on its own. */
  ended?: { panelId: string; fieldworkNumber: string; responseCount?: number; failed?: true; detail?: string }[];
  /** Quick study: fieldwork numbers that were stopped. */
  stopped?: string[];
  notAdmitted: { panelId: string; fieldworkNumber: string; reason: string }[];
}

export interface StudyRecord {
  studyNumber: string;
  kind: "full" | "quick";
  questionnaire: string;
  status: "admitting" | "running" | "stopping" | "closed";
  /** Quick study: number of ended fieldworks that closes the study (half of all panels, rounded up). */
  closeAfter: number;
  panels: PanelRecord[];
  report?: StudyReport;
}

interface PollInput {
  readonly polls: number;
}

const studyInputCodec = jsonCodec<StudyInput>({
  typeName: "StudyInput",
  decode: (value) => {
    const v = value as Partial<StudyInput>;
    if (
      typeof v?.studyNumber !== "string" ||
      typeof v.questionnaire !== "string" ||
      (v.kind !== "full" && v.kind !== "quick") ||
      !Array.isArray(v.panels) ||
      v.panels.some((p) => typeof p !== "string")
    ) {
      throw new TypeError("invalid StudyInput");
    }
    return v as StudyInput;
  },
});
const pollCodec = jsonCodec<PollInput>({
  typeName: "PollInput",
  decode: (value) => ({ polls: Number((value as PollInput)?.polls ?? 0) }),
});
const recordCodec = jsonCodec<StudyRecord>({
  typeName: "StudyRecord",
  decode: (value) => {
    if (typeof value !== "object" || value === null || !Array.isArray((value as StudyRecord).panels)) {
      throw new TypeError("invalid StudyRecord");
    }
    return value as StudyRecord;
  },
});

export const studyRecord = new Attribute("study-record", recordCodec);

export function fieldworkNumberFor(studyNumber: string, panelId: string): string {
  return `FW-${studyNumber}-${panelId}`;
}

async function forEachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
    }
  });
  await Promise.all(runners);
}

function pollDelayMs(polls: number): number {
  return Math.min(120, 2 ** Math.min(polls, 7)) * 1000;
}

const STEP_RETRY = { initialIntervalMs: 1000, maximumIntervalMs: 60_000 };

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Tries to start fieldwork on every panel and records which panels were admitted."
class AdmitPanels implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;
  public constructor(
    private readonly clientProvider: () => Client,
    private readonly fieldworkProvider: () => FieldworkFlow,
  ) {}
  public getStepType(): string {
    return "AdmitPanels";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30 * 60_000, heartbeatTimeoutMs: 10 * 60_000, executeRetry: STEP_RETRY };
  }
  public async execute(context: AsyncContext, input: StudyInput): Promise<StepDecision> {
    const client = this.clientProvider();
    const fieldwork = this.fieldworkProvider();
    const panels: PanelRecord[] = input.panels.map((panelId) => ({
      panelId,
      fieldworkNumber: fieldworkNumberFor(input.studyNumber, panelId),
      admitted: false,
    }));
    await forEachLimited(panels, 16, async (p) => {
      const result = await startOrJoinFieldwork(
        client,
        fieldwork,
        { fieldworkNumber: p.fieldworkNumber, panelId: p.panelId, questionnaire: input.questionnaire },
        // Same logical start from this study, whatever the retry.
        `study:${input.studyNumber}:${p.fieldworkNumber}`,
      );
      if (result.admitted) {
        p.admitted = true;
        p.runId = result.runId;
      } else {
        p.reason = result.reason;
      }
    });
    const record: StudyRecord = {
      studyNumber: input.studyNumber,
      kind: input.kind,
      questionnaire: input.questionnaire,
      status: "running",
      closeAfter: Math.ceil(input.panels.length / 2),
      panels,
    };
    studyRecord.set(context, record);
    return goTo(new StepRef("MonitorFieldwork"), { polls: 0 });
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Periodically reads each fieldwork, stops the rest of a quick study, and closes with the report."
class MonitorFieldwork implements Step<PollInput> {
  public readonly inputCodec = pollCodec;
  public constructor(
    private readonly clientProvider: () => Client,
    private readonly fieldworkProvider: () => FieldworkFlow,
  ) {}
  public getStepType(): string {
    return "MonitorFieldwork";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10 * 60_000, heartbeatTimeoutMs: 10 * 60_000, executeRetry: STEP_RETRY };
  }
  public waitFor(_context: Context, input: PollInput): Wait {
    return Wait.until(Timer.byDuration(pollDelayMs(input.polls), "reconcile"));
  }
  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    const client = this.clientProvider();
    const fieldwork = this.fieldworkProvider();
    const record = studyRecord.get(context)!;
    const admitted = record.panels.filter((p) => p.admitted);

    // 1. Reconcile every admitted fieldwork that has no outcome yet, by the run this study claimed.
    await forEachLimited(
      admitted.filter((p) => !p.outcome),
      16,
      async (p) => {
        const view = await readFieldwork(client, p.fieldworkNumber);
        if (!view) {
          p.outcome = { status: "failed", detail: "fieldwork is no longer available" };
        } else if (view.runId !== p.runId) {
          p.outcome = { status: "failed", detail: "fieldwork run was replaced by a newer run" };
        } else if (view.state === "ended") {
          p.outcome = view.outcome;
        } else if (view.state === "closed-without-result") {
          p.outcome = { status: "failed", detail: "fieldwork closed without a result" };
        }
      },
    );

    const unresolved = admitted.filter((p) => !p.outcome);
    // Fieldwork that stopped because of this study's own stop request does not count toward the half.
    const endedOnItsOwn = admitted.filter((p) => p.outcome && !(p.stopRequested && p.outcome.status === "stopped"));

    // 2. Decide.
    if (record.status === "running") {
      if (record.kind === "full") {
        if (unresolved.length === 0) return this.close(context, record);
      } else if (endedOnItsOwn.length >= Math.min(record.closeAfter, admitted.length)) {
        if (unresolved.length === 0) return this.close(context, record);
        record.status = "stopping";
        input = { polls: 0 };
      }
    }
    if (record.status === "stopping") {
      if (unresolved.length === 0) return this.close(context, record);
      await forEachLimited(
        unresolved.filter((p) => !p.stopRequested),
        16,
        async (p) => {
          await requestStop(client, fieldwork, p.fieldworkNumber, `quick study ${record.studyNumber} closing`);
          p.stopRequested = true;
        },
      );
    }
    studyRecord.set(context, record);
    return goTo(new StepRef("MonitorFieldwork"), { polls: input.polls + 1 });
  }

  private close(context: Context, record: StudyRecord): StepDecision {
    const line = (p: PanelRecord) => {
      const o = p.outcome!;
      return o.status === "completed"
        ? { panelId: p.panelId, fieldworkNumber: p.fieldworkNumber, responseCount: o.responseCount ?? 0 }
        : {
            panelId: p.panelId,
            fieldworkNumber: p.fieldworkNumber,
            failed: true as const,
            detail: o.detail ?? o.status,
          };
    };
    const admitted = record.panels.filter((p) => p.admitted);
    const notAdmitted = record.panels
      .filter((p) => !p.admitted)
      .map((p) => ({ panelId: p.panelId, fieldworkNumber: p.fieldworkNumber, reason: p.reason ?? "not admitted" }));
    const report: StudyReport = { studyNumber: record.studyNumber, kind: record.kind, notAdmitted };
    if (record.kind === "full") {
      report.results = admitted.map(line);
    } else {
      const stoppedByUs = (p: PanelRecord) => p.stopRequested && p.outcome?.status === "stopped";
      report.ended = admitted.filter((p) => !stoppedByUs(p)).map(line);
      report.stopped = admitted.filter(stoppedByUs).map((p) => p.fieldworkNumber);
    }
    record.status = "closed";
    record.report = report;
    studyRecord.set(context, record);
    return gracefulComplete(report);
  }
}

export class StudyFlow implements Flow<StudyInput> {
  private readonly admit: AdmitPanels;
  private readonly monitor: MonitorFieldwork;

  public constructor(clientProvider: () => Client, fieldworkProvider: () => FieldworkFlow) {
    this.admit = new AdmitPanels(clientProvider, fieldworkProvider);
    this.monitor = new MonitorFieldwork(clientProvider, fieldworkProvider);
  }

  public getFlowType(): string {
    return "StudyFlow";
  }

  public getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.admit).otherSteps(this.monitor);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [studyRecord] };
  }
}

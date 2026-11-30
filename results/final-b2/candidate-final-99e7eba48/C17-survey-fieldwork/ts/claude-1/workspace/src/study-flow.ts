import {
  Attribute,
  AttributeMap,
  Channel,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  StepList,
  StopType,
  Timer,
  Wait,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { startFieldwork, type FieldworkFlow } from "./fieldwork-flow.js";
import {
  endedNeeded,
  fieldworkNumberFor,
  studyFlowId,
  type FieldworkRecord,
  type FieldworkReport,
  type PanelResult,
  type StudyInput,
  type StudyReport,
} from "./model.js";
import { requireClient, type Wiring } from "./wiring.js";

const studyInputCodec = jsonCodec<StudyInput>();

export const studySpec = new Attribute("study-spec", studyInputCodec);
export const studyStatus = new Attribute("study-status", stringCodec);
export const studyReport = new Attribute("study-report", jsonCodec<StudyReport>());
/** One record per fieldwork, keyed by fieldwork number. At most 500 small records. */
export const fieldworks = new AttributeMap("fieldworks", jsonCodec<FieldworkRecord>());
const fieldworkReports = new Channel("fieldwork-reports", jsonCodec<FieldworkReport>());

/** A fieldwork can end silently (stopped by someone, timed out), so reconcile this often. */
const RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const STOP_RECONCILE_INTERVAL_MS = 60 * 1000;
const BATCH = 25;

async function mapInBatches<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    results.push(...(await Promise.all(items.slice(offset, offset + size).map((item) => work(item)))));
  }
  return results;
}

/** Ended on its own: reported an outcome, or closed without our stop. */
function isEnded(record: FieldworkRecord): boolean {
  return record.outcome !== undefined || (record.terminalStatus !== undefined && !record.stopRequested);
}

/** We know how it finished (ended or stopped). */
function isResolved(record: FieldworkRecord): boolean {
  return record.outcome !== undefined || record.terminalStatus !== undefined;
}

function recordsOf(context: Context, spec: StudyInput): FieldworkRecord[] {
  const records: FieldworkRecord[] = [];
  for (let index = 0; index < spec.panels.length; index++) {
    const record = fieldworks.get(context, fieldworkNumberFor(spec.studyNumber, index));
    if (record) records.push(record);
  }
  return records;
}

function panelResult(record: FieldworkRecord): PanelResult {
  if (record.outcome?.kind === "responses") {
    return { panel: record.panel, fieldworkNumber: record.fieldworkNumber, responseCount: record.outcome.count };
  }
  const failure =
    record.outcome?.kind === "failed"
      ? record.outcome.reason
      : `fieldwork ended without a result (${record.terminalStatus ?? "unknown"})`;
  return { panel: record.panel, fieldworkNumber: record.fieldworkNumber, failure };
}

/**
 * Learn what happened to a fieldwork from its own stored state. A running fieldwork stays unknown;
 * a closed one yields its terminal status and, when committed, its outcome. Other errors are thrown
 * so the Step retries.
 */
async function reconcileRecord(wiring: Wiring, fieldwork: FieldworkFlow, record: FieldworkRecord): Promise<FieldworkRecord> {
  if (isResolved(record)) return record;
  const client = requireClient(wiring);
  let status: string;
  try {
    status = (await client.describeFlow(record.fieldworkNumber)).status;
  } catch (failure: unknown) {
    if (failure instanceof FlowNotFoundError) return { ...record, terminalStatus: "notFound" };
    throw failure;
  }
  if (status === "running") return record;
  const [outcome] = await client.getAttributes(record.fieldworkNumber, fieldwork.outcome);
  return { ...record, terminalStatus: status, ...(outcome ? { outcome } : {}) };
}

/** Reconcile every unresolved record and store the ones that learned something. */
async function reconcileAll(
  wiring: Wiring,
  fieldwork: FieldworkFlow,
  context: Context,
  records: readonly FieldworkRecord[],
): Promise<void> {
  const unresolved = records.filter((record) => !isResolved(record));
  const reconciled = await mapInBatches(unresolved, BATCH, (record) => reconcileRecord(wiring, fieldwork, record));
  for (let index = 0; index < unresolved.length; index++) {
    const learned = reconciled[index];
    const before = unresolved[index];
    if (learned && before && learned !== before) fieldworks.set(context, before.fieldworkNumber, learned);
  }
}

/** True when the stop was accepted. A fieldwork already closed or closing ended on its own; reconcile reads how. */
async function stopFieldwork(client: Client, record: FieldworkRecord, studyNumber: string): Promise<boolean> {
  try {
    await client.stopFlow(record.fieldworkNumber, { type: StopType.CANCEL, reason: `study ${studyNumber} closed` });
    return true;
  } catch (failure: unknown) {
    if (
      failure instanceof FlowNotActiveOrNotFoundError ||
      failure instanceof FlowClosingError ||
      failure instanceof FlowNotFoundError
    ) {
      return false;
    }
    throw failure;
  }
}

const RETRIED_STEP: StepOptions = {
  executeMethodTimeoutMs: 10 * 60_000,
  executeRetry: { maximumAttempts: 10, totalDurationMs: 60 * 60_000 },
  executeLoadAttributeMaps: [fieldworks],
};

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Start one fieldwork on every panel of the study, using stable fieldwork numbers."
class StartStudyFieldwork implements Step<StudyInput> {
  public readonly inputCodec = studyInputCodec;

  public constructor(
    private readonly wiring: Wiring,
    private readonly fieldwork: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "StartStudyFieldwork";
  }

  public getStepOptions(): StepOptions {
    return RETRIED_STEP;
  }

  public async execute(context: Context, spec: StudyInput): Promise<StepDecision> {
    const client = requireClient(this.wiring);
    const parentFlowId = studyFlowId(spec.studyNumber);
    // A retried Execute repeats the same starts: same Flow ID and Request ID per panel.
    const starts = spec.panels.map((panel, index) => ({ panel, fieldworkNumber: fieldworkNumberFor(spec.studyNumber, index) }));
    await mapInBatches(starts, BATCH, (start) =>
      startFieldwork(client, this.fieldwork, { ...start, reportToStudyFlowId: parentFlowId }),
    );
    for (const start of starts) {
      fieldworks.set(context, start.fieldworkNumber, start);
    }
    studySpec.set(context, spec);
    studyStatus.set(context, "fieldwork-running");
    return goTo(AwaitFieldworkEnd, undefined);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Collect fieldwork reports, reconcile silent ones, and decide when the study may close."
class AwaitFieldworkEnd implements Step<void> {
  public constructor(
    private readonly wiring: Wiring,
    private readonly fieldwork: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "AwaitFieldworkEnd";
  }

  public getStepOptions(): StepOptions {
    return RETRIED_STEP;
  }

  public waitFor(_context: Context): Wait {
    return Wait.anyOf(fieldworkReports.atLeast(1), Timer.byDuration(RECONCILE_INTERVAL_MS, "reconcile-fieldwork"));
  }

  public async execute(context: Context): Promise<StepDecision> {
    const spec = studySpec.get(context);
    if (!spec) throw new Error("study spec missing");
    for (const report of fieldworkReports.results(context)) {
      const record = fieldworks.get(context, report.fieldworkNumber);
      // A repeated report changes nothing: the first outcome wins.
      if (record && !record.outcome) fieldworks.set(context, record.fieldworkNumber, { ...record, outcome: report.outcome });
    }
    if (context.hasTimerFired()) {
      await reconcileAll(this.wiring, this.fieldwork, context, recordsOf(context, spec));
    }
    const ended = recordsOf(context, spec).filter((record) => isEnded(record)).length;
    if (ended < endedNeeded(spec.kind, spec.panels.length)) return goTo(AwaitFieldworkEnd, undefined);
    if (spec.kind === "full") return goTo(CloseFullStudy, undefined);
    return goTo(StopRemainingFieldwork, undefined);
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Stop every fieldwork still running so it stops paying respondents, then learn how each one ended."
class StopRemainingFieldwork implements Step<void> {
  public constructor(
    private readonly wiring: Wiring,
    private readonly fieldwork: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "StopRemainingFieldwork";
  }

  public getStepOptions(): StepOptions {
    return RETRIED_STEP;
  }

  public async execute(context: Context): Promise<StepDecision> {
    const spec = studySpec.get(context);
    if (!spec) throw new Error("study spec missing");
    const client = requireClient(this.wiring);
    studyStatus.set(context, "stopping-remaining-fieldwork");
    const running = recordsOf(context, spec).filter((record) => !isResolved(record));
    const stopped = await mapInBatches(running, BATCH, (record) => stopFieldwork(client, record, spec.studyNumber));
    for (let index = 0; index < running.length; index++) {
      const record = running[index];
      if (record && stopped[index]) fieldworks.set(context, record.fieldworkNumber, { ...record, stopRequested: true });
    }
    await reconcileAll(this.wiring, this.fieldwork, context, recordsOf(context, spec));
    if (recordsOf(context, spec).some((record) => !isResolved(record))) return goTo(AwaitStoppedFieldwork, undefined);
    return goTo(CloseQuickStudy, undefined);
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Wait briefly, then read again how the stopping fieldworks ended."
class AwaitStoppedFieldwork implements Step<void> {
  public constructor(
    private readonly wiring: Wiring,
    private readonly fieldwork: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "AwaitStoppedFieldwork";
  }

  public getStepOptions(): StepOptions {
    return RETRIED_STEP;
  }

  public waitFor(_context: Context): Wait {
    return Wait.until(Timer.byDuration(STOP_RECONCILE_INTERVAL_MS, "stop-reconcile"));
  }

  public async execute(context: Context): Promise<StepDecision> {
    const spec = studySpec.get(context);
    if (!spec) throw new Error("study spec missing");
    await reconcileAll(this.wiring, this.fieldwork, context, recordsOf(context, spec));
    if (recordsOf(context, spec).some((record) => !isResolved(record))) return goTo(AwaitStoppedFieldwork, undefined);
    return goTo(CloseQuickStudy, undefined);
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Close a full study with the response count or failure of every panel."
class CloseFullStudy implements Step<void> {
  public getStepType(): string {
    return "CloseFullStudy";
  }

  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [fieldworks] };
  }

  public execute(context: Context): StepDecision {
    const spec = studySpec.get(context);
    if (!spec) throw new Error("study spec missing");
    const report: StudyReport = {
      studyNumber: spec.studyNumber,
      kind: "full",
      panels: recordsOf(context, spec).map((record) => panelResult(record)),
    };
    studyReport.set(context, report);
    studyStatus.set(context, "closed");
    return gracefulComplete(report);
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Close a quick study listing the panels that ended and the fieldwork numbers that were stopped."
class CloseQuickStudy implements Step<void> {
  public getStepType(): string {
    return "CloseQuickStudy";
  }

  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [fieldworks] };
  }

  public execute(context: Context): StepDecision {
    const spec = studySpec.get(context);
    if (!spec) throw new Error("study spec missing");
    const records = recordsOf(context, spec);
    const report: StudyReport = {
      studyNumber: spec.studyNumber,
      kind: "quick",
      endedPanels: records.filter((record) => isEnded(record)).map((record) => panelResult(record)),
      stoppedFieldworkNumbers: records.filter((record) => !isEnded(record)).map((record) => record.fieldworkNumber),
    };
    studyReport.set(context, report);
    studyStatus.set(context, "closed");
    return gracefulComplete(report);
  }
}

/** One study: starts fieldwork on every panel and closes by its kind. Flow ID is `study-<studyNumber>`. */
export class StudyFlow implements Flow<StudyInput> {
  private readonly startStudyFieldwork: StartStudyFieldwork;
  private readonly awaitFieldworkEnd: AwaitFieldworkEnd;
  private readonly stopRemainingFieldwork: StopRemainingFieldwork;
  private readonly awaitStoppedFieldwork: AwaitStoppedFieldwork;
  private readonly closeFullStudy = new CloseFullStudy();
  private readonly closeQuickStudy = new CloseQuickStudy();

  public constructor(wiring: Wiring, fieldwork: FieldworkFlow) {
    this.startStudyFieldwork = new StartStudyFieldwork(wiring, fieldwork);
    this.awaitFieldworkEnd = new AwaitFieldworkEnd(wiring, fieldwork);
    this.stopRemainingFieldwork = new StopRemainingFieldwork(wiring, fieldwork);
    this.awaitStoppedFieldwork = new AwaitStoppedFieldwork(wiring, fieldwork);
  }

  public getFlowType(): string {
    return "StudyFlow";
  }

  public getSteps(): StepList<StudyInput> {
    return StepList.startStep(this.startStudyFieldwork).otherSteps(
      this.awaitFieldworkEnd,
      this.stopRemainingFieldwork,
      this.awaitStoppedFieldwork,
      this.closeFullStudy,
      this.closeQuickStudy,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [studySpec, studyStatus, studyReport, fieldworks],
      channels: [fieldworkReports],
    };
  }

  /** Fieldwork flows call this when they end. It only publishes; the waiting Step records. */
  @rpc({ inputCodec: jsonCodec<FieldworkReport>() })
  public recordFieldworkOutcome(context: Context, report: FieldworkReport): void {
    fieldworkReports.publish(context, report);
  }
}

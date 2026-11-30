/**
 * SurveyStudyFlow: start fieldwork on every panel as a top-level Flow named by its fieldwork number.
 * A full study waits for all of them; a quick study closes at half (rounded up) and stops the
 * fieldwork still going.
 */

import {
  Attribute,
  AttributeMap,
  Channel,
  ChannelMap,
  FlowAlreadyStartedError,
  IdReusePolicy,
  StepList,
  StepMovement,
  Timer,
  Wait,
  booleanCodec,
  forceComplete,
  forceFail,
  goTo,
  goToMany,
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

import {
  ClaimedRunNotVisibleError,
  claimExistingRun,
  classifyStopListRun,
  reconcileFieldwork,
  startFieldworkRun,
  stopFieldworkRun,
  stoppedAtCloseRecord,
} from "./fieldwork-client.js";
import type { FieldworkFlow } from "./fieldwork-flow.js";
import {
  DEFAULT_TRACKING_INTERVALS,
  FIELDWORK_PENDING,
  FIELDWORK_REJECTED,
  FIELDWORK_STARTED,
  FIELDWORK_STOPPED_AT_CLOSE,
  FIELDWORK_STOPPING,
  MAX_PANELS,
  MIN_PANELS,
  fieldworkRequests,
  fieldworkStartRequestId,
  fieldworkStopSource,
  quorumOf,
  type AdmissionWait,
  type EndedPanel,
  type FieldworkEndObservation,
  type FieldworkRecord,
  type FieldworkReport,
  type FieldworkRequest,
  type FieldworkStartResult,
  type FieldworkStopItem,
  type FieldworkStopList,
  type QuorumWait,
  type StudyReport,
  type SurveyStudy,
  type TrackedFieldwork,
  type TrackingIntervals,
} from "./survey-models.js";

export const studyReport = new Attribute("studyReport", jsonCodec<StudyReport>({ typeName: "StudyReport" }));
/** One record per fieldwork, keyed by fieldwork number. */
export const fieldworkRecords = new AttributeMap(
  "fieldworkRecords",
  jsonCodec<FieldworkRecord>({ typeName: "FieldworkRecord" }),
);
/** Serializes every write to fieldworkRecords; it stores no value. */
export const fieldworkRecordsLock = new Attribute("fieldworkRecordsLock", booleanCodec);
/** One message per start decision: true when a run was claimed. */
export const fieldworkAdmitted = new Channel("fieldworkAdmitted", booleanCodec);
/** One message, the fieldwork number, when a claimed run is confirmed ended. */
export const fieldworkEnded = new Channel("fieldworkEnded", stringCodec);
/** Wakes the Step that tracks a fieldwork when its report arrives. */
export const fieldworkReported = new ChannelMap("fieldworkReported", booleanCodec);

function loadFieldworkRecord(context: Context, fieldworkNumber: string): FieldworkRecord | undefined {
  return fieldworkRecords.get(context, fieldworkNumber) as FieldworkRecord | undefined;
}

/** Writes and returns the final report from the records. */
function buildClosedReport(context: Context): StudyReport {
  const report = studyReport.get(context);
  if (report === undefined) {
    throw new Error("study report is missing");
  }
  const endedPanels: EndedPanel[] = [];
  const stopped: string[] = [];
  const rejected: string[] = [];
  for (const fieldworkNumber of [...fieldworkRecords.getAllInstanceKeys(context)].sort()) {
    const record = loadFieldworkRecord(context, fieldworkNumber);
    if (record === undefined) {
      continue;
    }
    if (record.status === FIELDWORK_REJECTED) {
      rejected.push(fieldworkNumber);
    } else if (record.status === FIELDWORK_STOPPED_AT_CLOSE) {
      stopped.push(fieldworkNumber);
    } else {
      endedPanels.push({
        panelId: record.panelId,
        fieldworkNumber,
        status: record.status,
        failed: record.status !== "completed",
        responseCount: record.responseCount,
      });
    }
  }
  const closed: StudyReport = {
    ...report,
    closed: true,
    endedPanels,
    stoppedFieldworkNumbers: stopped,
    rejectedFieldworkNumbers: rejected,
  };
  studyReport.set(context, closed);
  return closed;
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Open the report, register every fieldwork number as pending, and start fieldwork on every panel."
class StartSurveyStudy implements Step<SurveyStudy> {
  public getStepType(): string {
    return "StartSurveyStudy";
  }

  /** Takes the records lock, so registration never races a start or a report. */
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [fieldworkRecordsLock.lock()] };
  }

  public execute(context: Context, study: SurveyStudy): StepDecision {
    if (study.panelIds.length < MIN_PANELS || study.panelIds.length > MAX_PANELS) {
      return forceFail(`a study needs ${MIN_PANELS} to ${MAX_PANELS} panels`);
    }
    if (new Set(study.panelIds).size !== study.panelIds.length) {
      return forceFail("duplicate panel");
    }
    const report: StudyReport = {
      studyNumber: study.studyNumber,
      kind: study.kind,
      closed: false,
      endedPanels: [],
      stoppedFieldworkNumbers: [],
      rejectedFieldworkNumbers: [],
    };
    studyReport.set(context, report);
    const admissionWait: AdmissionWait = { kind: study.kind, panelCount: study.panelIds.length };
    const requests = fieldworkRequests(context.flowId, study);
    for (const request of requests) {
      fieldworkRecords.set(context, request.fieldworkNumber, { panelId: request.panelId, status: FIELDWORK_PENDING });
    }
    return goToMany(
      StepMovement.of(AwaitFieldworkAdmissions, admissionWait),
      ...requests.map((request) => StepMovement.of(StartFieldwork, request)),
    );
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Start the panel's fieldwork as a top-level Flow named by its fieldwork number, holding no lock."
class StartFieldwork implements Step<FieldworkRequest> {
  public constructor(
    private readonly getClient: () => Client,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "StartFieldwork";
  }

  /** Takes no lock: the report RPC takes the records lock, so Client calls run outside it. */
  public async execute(_context: Context, request: FieldworkRequest): Promise<StepDecision> {
    // Calling a field through this would hide the Step class from the Flow visualizer.
    const getClient = this.getClient;
    const client = getClient();
    let runId: string | undefined;
    try {
      // A retried Execute sends the same Request ID, so Dex returns the run it already started.
      runId = await startFieldworkRun(
        client,
        this.fieldworkFlow,
        request,
        fieldworkStartRequestId(request),
        IdReusePolicy.DISALLOW,
      );
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
      // Another start created this number; track it only when its business identity matches.
      runId = await claimExistingRun(client, request);
    }
    const result: FieldworkStartResult = { request, runId };
    return goTo(ClaimFieldwork, result);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Under the records lock, record the claimed run or the rejected admission once."
class ClaimFieldwork implements Step<FieldworkStartResult> {
  public getStepType(): string {
    return "ClaimFieldwork";
  }

  /** Takes the records lock, so the claim never races a report or the close. */
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [fieldworkRecordsLock.lock()],
      executeLoadAttributeMaps: [fieldworkRecords],
    };
  }

  public execute(context: Context, result: FieldworkStartResult): StepDecision {
    const { request, runId } = result;
    const record = loadFieldworkRecord(context, request.fieldworkNumber);
    // Recheck the record: only a pending start is decided, so each start counts once.
    if (record === undefined || record.status !== FIELDWORK_PENDING) {
      return gracefulComplete();
    }
    if (runId === undefined) {
      fieldworkRecords.set(context, request.fieldworkNumber, { ...record, status: FIELDWORK_REJECTED });
      fieldworkAdmitted.publish(context, false);
      return gracefulComplete();
    }
    fieldworkRecords.set(context, request.fieldworkNumber, { ...record, status: FIELDWORK_STARTED, runId });
    fieldworkAdmitted.publish(context, true);
    const tracked: TrackedFieldwork = { fieldworkNumber: request.fieldworkNumber, runId };
    return goTo(AwaitFieldwork, tracked);
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Wait until every panel's start is decided, then set how many ended fieldwork close the study."
class AwaitFieldworkAdmissions implements Step<AdmissionWait> {
  public getStepType(): string {
    return "AwaitFieldworkAdmissions";
  }

  /** Takes the records lock and loads the records to count the claimed runs. */
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [fieldworkRecordsLock.lock()],
      executeLoadAttributeMaps: [fieldworkRecords],
    };
  }

  public waitFor(_context: Context, wait: AdmissionWait): Wait {
    return Wait.until(fieldworkAdmitted.forN(wait.panelCount));
  }

  public execute(context: Context, wait: AdmissionWait): StepDecision {
    let admitted = 0;
    for (const fieldworkNumber of fieldworkRecords.getAllInstanceKeys(context)) {
      const record = loadFieldworkRecord(context, fieldworkNumber);
      if (record !== undefined && record.status !== FIELDWORK_REJECTED) {
        admitted += 1;
      }
    }
    // Rejected admissions never count toward the quorum.
    const endedNeeded = wait.kind === "quick" ? Math.min(quorumOf(wait.panelCount), admitted) : admitted;
    if (endedNeeded === 0) {
      return forceComplete(buildClosedReport(context));
    }
    const quorumWait: QuorumWait = { endedNeeded };
    return goTo(CloseSurveyStudy, quorumWait);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Read the claimed fieldwork run on a report or at each interval, holding no lock, until it has ended."
class AwaitFieldwork implements Step<TrackedFieldwork> {
  public constructor(
    private readonly getClient: () => Client,
    private readonly intervals: TrackingIntervals,
  ) {}

  public getStepType(): string {
    return "AwaitFieldwork";
  }

  /** Loads the records without the lock; RecordFieldworkEnd rechecks them under it. */
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [fieldworkRecords] };
  }

  public waitFor(_context: Context, tracked: TrackedFieldwork): Wait {
    const intervalMs = tracked.confirmSoon === true ? this.intervals.confirmMs : this.intervals.reconcileMs;
    return Wait.anyOf(fieldworkReported.forOne(tracked.fieldworkNumber), Timer.byDuration(intervalMs));
  }

  public async execute(context: Context, tracked: TrackedFieldwork): Promise<StepDecision> {
    const record = loadFieldworkRecord(context, tracked.fieldworkNumber);
    if (record === undefined || record.status !== FIELDWORK_STARTED || record.runId !== tracked.runId) {
      return gracefulComplete();
    }
    // Calling a field through this would hide the Step class from the Flow visualizer.
    const getClient = this.getClient;
    // Only the claimed run's terminal state ends the record; a report alone never does.
    const ended = await reconcileFieldwork(getClient(), tracked.fieldworkNumber, record);
    if (ended.status === FIELDWORK_STARTED) {
      const next: TrackedFieldwork = { ...tracked, confirmSoon: record.responseCount !== undefined };
      return goTo(AwaitFieldwork, next);
    }
    const observed: FieldworkEndObservation = {
      fieldworkNumber: tracked.fieldworkNumber,
      runId: tracked.runId,
      ended,
    };
    return goTo(RecordFieldworkEnd, observed);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Under the records lock, record the claimed run's terminal state once and count it as ended."
class RecordFieldworkEnd implements Step<FieldworkEndObservation> {
  public getStepType(): string {
    return "RecordFieldworkEnd";
  }

  /** Takes the same lock as the report RPC and loads the records. */
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [fieldworkRecordsLock.lock()],
      executeLoadAttributeMaps: [fieldworkRecords],
    };
  }

  public execute(context: Context, observed: FieldworkEndObservation): StepDecision {
    const record = loadFieldworkRecord(context, observed.fieldworkNumber);
    // Recheck under the lock: the close may have taken this run, and each run ends once.
    if (record === undefined || record.status !== FIELDWORK_STARTED || record.runId !== observed.runId) {
      return gracefulComplete();
    }
    let ended = observed.ended;
    if (ended.status === "completed" && record.responseCount !== undefined) {
      // A report committed after the unlocked read still counts.
      ended = { ...ended, responseCount: record.responseCount };
    }
    fieldworkRecords.set(context, observed.fieldworkNumber, ended);
    fieldworkEnded.publish(context, observed.fieldworkNumber);
    return gracefulComplete();
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Wait until enough fieldwork has ended, then commit the stop list of every claimed fieldwork not yet ended."
class CloseSurveyStudy implements Step<QuorumWait> {
  public getStepType(): string {
    return "CloseSurveyStudy";
  }

  /** Takes the records lock, so no start or report changes a record while the study closes. */
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [fieldworkRecordsLock.lock()],
      executeLoadAttributeMaps: [fieldworkRecords],
    };
  }

  public waitFor(_context: Context, wait: QuorumWait): Wait {
    return Wait.until(fieldworkEnded.forN(wait.endedNeeded));
  }

  public execute(context: Context, _wait: QuorumWait): StepDecision {
    const items: FieldworkStopItem[] = [];
    for (const fieldworkNumber of [...fieldworkRecords.getAllInstanceKeys(context)].sort()) {
      const record = loadFieldworkRecord(context, fieldworkNumber);
      if (record === undefined) {
        continue;
      }
      if (record.status === FIELDWORK_PENDING) {
        throw new Error(`fieldwork ${fieldworkNumber} has no start decision`);
      }
      if (record.status !== FIELDWORK_STARTED) {
        continue;
      }
      // Committed before any stop: later reports and end records leave this run to the close.
      items.push({ fieldworkNumber, record });
      fieldworkRecords.set(context, fieldworkNumber, { ...record, status: FIELDWORK_STOPPING });
    }
    if (items.length === 0) {
      return forceComplete(buildClosedReport(context));
    }
    const stopList: FieldworkStopList = { items };
    return goTo(StopRemainingFieldwork, stopList);
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Holding no lock, read each run on the stop list and stop it while it still runs."
class StopRemainingFieldwork implements Step<FieldworkStopList> {
  public constructor(
    private readonly getClient: () => Client,
    private readonly fieldworkFlow: FieldworkFlow,
  ) {}

  public getStepType(): string {
    return "StopRemainingFieldwork";
  }

  /** Takes no lock: the report RPC takes the records lock, so Client calls run outside it. */
  public async execute(context: Context, stopList: FieldworkStopList): Promise<StepDecision> {
    // Calling a field through this would hide the Step class from the Flow visualizer.
    const getClient = this.getClient;
    const client = getClient();
    const outcomes: FieldworkStopItem[] = [];
    for (const { fieldworkNumber, record } of stopList.items) {
      const stopSource = fieldworkStopSource(context.flowId, record.runId ?? "");
      // Read the claimed run first: stop only that run, and only while it still runs.
      let current = await classifyStopListRun(client, fieldworkNumber, record, stopSource);
      if (current === undefined && record.runId !== undefined) {
        // Still going: stop it so it stops paying respondents. A retried Execute stops it again.
        const stopped = await stopFieldworkRun(
          client,
          this.fieldworkFlow,
          fieldworkNumber,
          record.runId,
          stopSource,
          "quick study closed",
        );
        // Not stopped here: the claimed run ended meanwhile, perhaps stopped by an earlier attempt.
        current = stopped
          ? stoppedAtCloseRecord(record)
          : await classifyStopListRun(client, fieldworkNumber, record, stopSource);
      }
      if (current === undefined) {
        throw new ClaimedRunNotVisibleError(fieldworkNumber);
      }
      outcomes.push({ fieldworkNumber, record: current });
    }
    const finished: FieldworkStopList = { items: outcomes };
    return goTo(FinishSurveyStudy, finished);
  }
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Under the records lock, record each stopped or ended run on the stop list and close with the report."
class FinishSurveyStudy implements Step<FieldworkStopList> {
  public getStepType(): string {
    return "FinishSurveyStudy";
  }

  /** Takes the records lock, so the outcomes and the report commit together. */
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [fieldworkRecordsLock.lock()],
      executeLoadAttributeMaps: [fieldworkRecords],
    };
  }

  public execute(context: Context, outcomes: FieldworkStopList): StepDecision {
    for (const item of outcomes.items) {
      const record = loadFieldworkRecord(context, item.fieldworkNumber);
      // Recheck: only the run this close put on the stop list takes the outcome.
      if (record === undefined || record.status !== FIELDWORK_STOPPING || record.runId !== item.record.runId) {
        continue;
      }
      fieldworkRecords.set(context, item.fieldworkNumber, item.record);
    }
    // Every claimed fieldwork has ended or was asked to stop; the trackers have nothing left to do.
    return forceComplete(buildClosedReport(context));
  }
}

export class SurveyStudyFlow implements Flow<SurveyStudy> {
  private readonly startFieldwork: StartFieldwork;
  private readonly awaitFieldwork: AwaitFieldwork;
  private readonly stopRemainingFieldwork: StopRemainingFieldwork;

  /**
   * @param getClient - Returns the Client that starts, reads, and stops fieldwork; it is called only during execute.
   * @param fieldworkFlow - The registered fieldwork Flow.
   * @param intervals - How often an unended fieldwork is read.
   */
  public constructor(
    getClient: () => Client,
    fieldworkFlow: FieldworkFlow,
    intervals: TrackingIntervals = DEFAULT_TRACKING_INTERVALS,
  ) {
    this.startFieldwork = new StartFieldwork(getClient, fieldworkFlow);
    this.awaitFieldwork = new AwaitFieldwork(getClient, intervals);
    this.stopRemainingFieldwork = new StopRemainingFieldwork(getClient, fieldworkFlow);
  }

  public getFlowType(): string {
    return "SurveyStudyFlow";
  }

  public getSteps(): StepList<SurveyStudy> {
    return StepList.startStep(new StartSurveyStudy()).otherSteps(
      this.startFieldwork,
      new ClaimFieldwork(),
      new AwaitFieldworkAdmissions(),
      this.awaitFieldwork,
      new RecordFieldworkEnd(),
      new CloseSurveyStudy(),
      this.stopRemainingFieldwork,
      new FinishSurveyStudy(),
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [studyReport, fieldworkRecords, fieldworkRecordsLock],
      channels: [fieldworkAdmitted, fieldworkEnded, fieldworkReported],
    };
  }

  /**
   * Caches the count a claimed run reports and wakes its tracking Step. The run has not
   * completed when it reports, so the report never ends the record. A report from another run,
   * a repeated report, or one for a number this study does not track changes nothing.
   */
  @rpc({ lockAttributes: [fieldworkRecordsLock.lock()], loadAttributeMaps: [fieldworkRecords] })
  public recordFieldworkResult(context: Context, report: FieldworkReport): void {
    const record = loadFieldworkRecord(context, report.fieldworkNumber);
    if (
      record === undefined ||
      record.status !== FIELDWORK_STARTED ||
      record.runId !== report.runId ||
      record.responseCount !== undefined
    ) {
      return;
    }
    fieldworkRecords.set(context, report.fieldworkNumber, { ...record, responseCount: report.responseCount });
    fieldworkReported.publish(context, report.fieldworkNumber, true);
  }
}

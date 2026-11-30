import {
  Attribute, Channel, ExecuteFailure, InitialAttribute, StepList, StepMovement, Timer, Wait,
  deadEnd, forceComplete, goTo, goToMany, jsonCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { requestKey, studyId, studyRequest, type Outcome, type Panel, type StudyRequest } from "./domain.js";
import type { Admission, FieldworkJobs } from "./fieldwork.js";

type AdmittedPanel = Panel & { runId: string };
type RejectedPanel = Panel & { reason: "different_request_running" };
type PanelAdmission = Panel & Admission;
type PanelResult = AdmittedPanel & { outcome: Outcome };
type ReportedOutcome =
  | { status: "completed"; responseCount: number }
  | { status: "failed"; reason: Exclude<Outcome, { status: "completed" }>["reason"] };

interface Report {
  studyNumber: string;
  kind: StudyRequest["kind"];
  ended: Array<Panel & ReportedOutcome>;
  stoppedFieldworkNumbers: string[];
  notAdmitted: RejectedPanel[];
}

const request = new Attribute("study-request", jsonCodec<StudyRequest>({ decode: studyRequest }));
const admissions = new Channel("admission-results", jsonCodec<PanelAdmission>());
const roster = new Attribute("study-roster", jsonCodec<{ admitted: AdmittedPanel[]; notAdmitted: RejectedPanel[] }>());
const outcomes = new Attribute("study-outcomes", jsonCodec<PanelResult[]>());
const closing = new Attribute("study-closing", jsonCodec<{ phase: "stopping" }>());
const report = new Attribute("study-report", jsonCodec<Report>());

function saveReport(context: Context, results: PanelResult[], notAdmitted: RejectedPanel[]): Report {
  const study = request.get(context)!;
  const byPanel = new Map(results.map(entry => [entry.panelId, entry.outcome]));
  const output: Report = {
    studyNumber: study.studyNumber,
    kind: study.kind,
    ended: [],
    stoppedFieldworkNumbers: [],
    notAdmitted,
  };
  for (const panel of study.panels) {
    const outcome = byPanel.get(panel.panelId);
    if (!outcome) continue;
    if (study.kind === "quick" && outcome.status === "stopped") {
      output.stoppedFieldworkNumbers.push(panel.fieldworkNumber);
    } else if (outcome.status === "completed") {
      output.ended.push({ ...panel, status: "completed", responseCount: outcome.responseCount });
    } else {
      output.ended.push({ ...panel, status: "failed", reason: outcome.reason });
    }
  }
  report.set(context, output);
  return output;
}

// dex:group group-id:admit group-label:"Admit panels"
// dex:explanation text:"Start an independent admission branch for each requested panel."
class LaunchStudy implements Step<StudyRequest> {
  readonly inputCodec = jsonCodec<StudyRequest>({ decode: studyRequest });
  getStepType() { return "LaunchStudy"; }

  execute(_context: Context, study: StudyRequest): StepDecision {
    return goToMany(
      StepMovement.of(CollectAdmissions, undefined),
      ...study.panels.map(panel => StepMovement.of(AdmitPanel, panel)),
    );
  }
}

// dex:group group-id:admit group-label:"Admit panels"
// dex:explanation text:"Start or claim a matching fieldwork run and publish the admission decision."
class AdmitPanel implements Step<Panel> {
  constructor(private readonly jobs: FieldworkJobs) {}
  getStepType() { return "AdmitPanel"; }
  getStepOptions(): StepOptions { return { executeFailure: ExecuteFailure.proceedTo(RetryAdmitPanel) }; }

  async execute(context: Context, panel: Panel): Promise<StepDecision> {
    const study = request.get(context)!;
    const result = await this.jobs.start({ ...panel, questionnaire: study.questionnaire }, context.runId);
    admissions.publish(context, { ...panel, ...result });
    return deadEnd();
  }
}

// dex:group group-id:admit group-label:"Admit panels"
// dex:explanation text:"Record the complete roster and begin reconciliation for admitted fieldwork."
class CollectAdmissions implements Step<void> {
  getStepType() { return "CollectAdmissions"; }
  waitFor(context: Context): Wait { return Wait.until(admissions.forN(request.get(context)!.panels.length)); }

  execute(context: Context): StepDecision {
    const study = request.get(context)!;
    const byPanel = new Map(admissions.results(context).map(result => [result.panelId, result]));
    const admitted: AdmittedPanel[] = [];
    const notAdmitted: RejectedPanel[] = [];
    for (const panel of study.panels) {
      const decision = byPanel.get(panel.panelId)!;
      if (decision.admitted) admitted.push({ ...panel, runId: decision.runId });
      else notAdmitted.push({ ...panel, reason: decision.reason });
    }
    roster.set(context, { admitted, notAdmitted });
    if (!admitted.length) return forceComplete(saveReport(context, [], notAdmitted));
    return goTo(ReconcileStudy, undefined);
  }
}

// dex:group group-id:track group-label:"Track outcomes"
// dex:explanation text:"Reconcile unresolved runs in bounded batches and apply the study closing rule."
class ReconcileStudy implements Step<void> {
  constructor(private readonly jobs: FieldworkJobs, private readonly pollMs: number) {}
  getStepType() { return "ReconcileStudy"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000,
      heartbeatTimeoutMs: 60_000,
      executeFailure: ExecuteFailure.proceedTo(RetryReconcileStudy),
    };
  }
  waitFor(): Wait { return Wait.until(Timer.byDuration(this.pollMs, "reconcile-fieldwork")); }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const { admitted, notAdmitted } = roster.get(context)!;
    const byPanel = new Map((outcomes.get(context) ?? []).map(entry => [entry.panelId, entry]));
    const pending = admitted.filter(panel => !byPanel.has(panel.panelId));
    const batchSize = 24;
    let readError: unknown;
    let heartbeatAt = Date.now() + 20_000;

    for (let offset = 0; offset < pending.length; offset += batchSize) {
      context.cancellationSignal.throwIfAborted();
      const batch = pending.slice(offset, offset + batchSize);
      const reads = await Promise.allSettled(batch.map(async panel => {
        const outcome = await this.jobs.outcome(panel.fieldworkNumber, panel.runId);
        return outcome && { ...panel, outcome };
      }));
      for (const read of reads) {
        if (read.status === "rejected") readError = read.reason;
        else if (read.value) byPanel.set(read.value.panelId, read.value);
      }
      if (Date.now() >= heartbeatAt) {
        await context.recordHeartbeat(undefined);
        heartbeatAt = Date.now() + 20_000;
      }
    }
    if (readError) console.error("A fieldwork outcome read will be retried", readError);

    const results = [...byPanel.values()];
    if (results.length) outcomes.set(context, results);
    if (results.length === admitted.length) return forceComplete(saveReport(context, results, notAdmitted));

    const study = request.get(context)!;
    const threshold = Math.ceil(study.panels.length / 2);
    if (study.kind === "quick" && !closing.get(context) && results.length >= threshold) {
      closing.set(context, { phase: "stopping" });
      const stillRunning = pending.filter(panel => !byPanel.has(panel.panelId));
      return goToMany(
        StepMovement.of(ReconcileStudy, undefined),
        ...stillRunning.map(panel => StepMovement.of(StopAdmittedFieldwork, panel)),
      );
    }
    return goTo(ReconcileStudy, undefined);
  }
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Request a stop on the admitted run without targeting any replacement run."
class StopAdmittedFieldwork implements Step<AdmittedPanel> {
  constructor(private readonly jobs: FieldworkJobs) {}
  getStepType() { return "StopAdmittedFieldwork"; }
  getStepOptions(): StepOptions { return { executeFailure: ExecuteFailure.proceedTo(RetryStopAdmittedFieldwork) }; }

  async execute(_context: Context, panel: AdmittedPanel): Promise<StepDecision> {
    await this.jobs.stop(panel.fieldworkNumber, panel.runId);
    return deadEnd();
  }
}

// dex:group group-id:admit group-label:"Admit panels"
// dex:explanation text:"Restart the admission attempt with the same fieldwork request identity."
class RetryAdmitPanel implements Step<Panel> {
  getStepType() { return "RetryAdmitPanel"; }
  execute(_context: Context, panel: Panel): StepDecision { return goTo(AdmitPanel, panel); }
}

// dex:group group-id:track group-label:"Track outcomes"
// dex:explanation text:"Resume reconciliation after an unavailable state read."
class RetryReconcileStudy implements Step<void> {
  getStepType() { return "RetryReconcileStudy"; }
  execute(): StepDecision { return goTo(ReconcileStudy, undefined); }
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Resend the idempotent stop command after an uncertain delivery."
class RetryStopAdmittedFieldwork implements Step<AdmittedPanel> {
  getStepType() { return "RetryStopAdmittedFieldwork"; }
  execute(_context: Context, panel: AdmittedPanel): StepDecision { return goTo(StopAdmittedFieldwork, panel); }
}

export class StudyFlow implements Flow<StudyRequest> {
  private readonly launch = new LaunchStudy();
  private readonly admit: AdmitPanel;
  private readonly collectAdmissions = new CollectAdmissions();
  private readonly reconcile: ReconcileStudy;
  private readonly stop: StopAdmittedFieldwork;
  private readonly retryAdmit = new RetryAdmitPanel();
  private readonly retryReconcile = new RetryReconcileStudy();
  private readonly retryStop = new RetryStopAdmittedFieldwork();

  constructor(jobs: FieldworkJobs, pollMs: number) {
    this.admit = new AdmitPanel(jobs);
    this.reconcile = new ReconcileStudy(jobs, pollMs);
    this.stop = new StopAdmittedFieldwork(jobs);
  }

  getFlowType() { return "Study"; }

  getSteps() {
    return StepList.startStep(this.launch).otherSteps(
      this.admit, this.collectAdmissions, this.reconcile, this.stop,
      this.retryAdmit, this.retryReconcile, this.retryStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [request, roster, outcomes, closing, report], channels: [admissions] };
  }
}

export function startStudy(client: Client, flow: StudyFlow, study: StudyRequest) {
  return client.startFlow(flow, studyId(study.studyNumber), study, {
    requestId: requestKey("study-start", study),
    ignoreAlreadyStarted: true,
    attributes: [InitialAttribute.of(request, study)],
  });
}

export async function readStudy(client: Client, studyNumber: string) {
  const id = studyId(studyNumber);
  const info = await client.describeFlow(id);
  const [study, currentRoster, results, currentPhase, result] = await client.getAttributes(id, request, roster, outcomes, closing, report);
  const phase = result ? "closed" : info.status !== "running" ? info.status :
    currentPhase ? "stopping" : currentRoster ? "fieldwork" : "admitting";
  return {
    ...info,
    studyNumber,
    kind: study?.kind,
    phase,
    panelCount: study?.panels.length,
    admittedCount: currentRoster?.admitted.length,
    endedCount: phase === "closed" ? currentRoster?.admitted.length : results?.length ?? 0,
    notAdmitted: currentRoster?.notAdmitted,
    report: result,
  };
}

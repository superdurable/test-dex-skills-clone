import {
  Attribute, Channel, StepList, Timer, Wait, booleanCodec, declareRPCMethod, doubleCodec, gracefulComplete,
  forceFail, goTo, IdReusePolicy, InitialAttribute, type StartFlowOptions, stringCodec, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  MAX_CONCURRENT_GRADINGS, MAX_WAITING_SHEETS, RECONCILE_INTERVAL_MS,
  gradingReportCodec, sessionCountsCodec, sessionStartCodec, stringListCodec,
  type GradingGateway, type GradingReport, type SessionCounts, type SessionStart, type SubmitResult,
} from "./types.js";

// Counters. `acceptedCount` is written under one lock by the submit RPC (and the first
// batch is set at start). Everything else is written only by DispatchSheets.
export const acceptedCount = new Attribute("accepted-count", doubleCodec);
export const startedCount = new Attribute("started-count", doubleCodec);
export const gradedCount = new Attribute("graded-count", doubleCodec);
export const failedCount = new Attribute("failed-count", doubleCodec);
/** Grading numbers currently being graded (at most 10). */
export const sessionClosed = new Attribute("session-closed", booleanCodec);
export const activeGradings = new Attribute("active-gradings", stringListCodec);
/** Sheets accepted and not yet handed to grading. The pending messages are the waiting queue. */
export const sheetArrivals = new Channel("sheet-arrivals", stringCodec);
export const gradingReports = new Channel("grading-reports", gradingReportCodec);

// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Queue the first batch of sheets from the scanning stations."
class QueueFirstBatch implements Step<SessionStart> {
  public readonly inputCodec = sessionStartCodec;
  public getStepType(): string {
    return "QueueFirstBatch";
  }
  public execute(context: Context, start: SessionStart): StepDecision {
    if (start.sheetIds.length === 0 || start.sheetIds.length > MAX_WAITING_SHEETS) {
      return forceFail(`first batch must hold 1..${MAX_WAITING_SHEETS} sheets`);
    }
    for (const sheetId of start.sheetIds) sheetArrivals.publish(context, sheetId);
    return goTo(DispatchSheets, undefined);
  }
}

// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Hand waiting sheets to grading up to the license limit, count finished gradings, and end the session when it is idle."
class DispatchSheets implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly gradings: GradingGateway) {}
  public getStepType(): string {
    return "DispatchSheets";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 5 * 60_000, executeRetry: { maximumAttempts: 5, totalDurationMs: 30 * 60_000 } };
  }
  public waitFor(context: Context): Wait {
    const active = activeGradings.get(context) ?? [];
    const free = MAX_CONCURRENT_GRADINGS - active.length;
    if (active.length === 0) return Wait.until(sheetArrivals.range(1, free));
    // Running gradings report through the channel; the timer guards against a lost report.
    return free > 0
      ? Wait.anyOf(sheetArrivals.range(1, free), gradingReports.atLeast(1), Timer.byDuration(RECONCILE_INTERVAL_MS, "reconcile-gradings"))
      : Wait.anyOf(gradingReports.atLeast(1), Timer.byDuration(RECONCILE_INTERVAL_MS, "reconcile-gradings"));
  }
  public async execute(context: Context): Promise<StepDecision> {
    const active = [...(activeGradings.get(context) ?? [])];
    let graded = gradedCount.get(context);
    let failed = failedCount.get(context);
    const finish = (report: GradingReport) => {
      const position = active.indexOf(report.gradingNumber);
      if (position < 0) return; // duplicate or unknown report
      active.splice(position, 1);
      if (report.failed) failed += 1;
      else graded += 1;
    };
    for (const report of gradingReports.results(context)) finish(report);
    if (context.hasTimerFired()) {
      for (const gradingNumber of [...active]) {
        const finished = await this.gradings.readFinishedGrading(gradingNumber);
        if (finished) finish(finished);
      }
    }
    // The wait admitted at most the free slots at that time; reports only free more.
    const sheets = sheetArrivals.results(context).slice(0, MAX_CONCURRENT_GRADINGS - active.length);
    let started = startedCount.get(context);
    for (const sheetId of sheets) {
      started += 1;
      const gradingNumber = `grading-${context.flowId}-${started}`;
      await this.gradings.startGrading({ gradingNumber, sessionFlowId: context.flowId, sheetId, reportToSession: true });
      active.push(gradingNumber);
    }
    startedCount.set(context, started);
    gradedCount.set(context, graded);
    failedCount.set(context, failed);
    activeGradings.set(context, active);
    if (active.length > 0) return goTo(DispatchSheets, undefined);
    return goTo(EndSessionIfIdle, undefined);
  }
}

// dex:group group-id:session group-label:"Session"
// dex:explanation text:"End the session when no sheet is waiting or being graded; otherwise go back to dispatching."
class EndSessionIfIdle implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string {
    return "EndSessionIfIdle";
  }
  public getStepOptions(): StepOptions {
    // Same lock as submitSheet: no sheet can be accepted between this check and the close.
    return { executeLockAttributes: [acceptedCount.lock()], executeRetry: { maximumAttempts: 50, totalDurationMs: 30 * 60_000 } };
  }
  public execute(context: Context): StepDecision {
    if (acceptedCount.get(context) > startedCount.get(context)) return goTo(DispatchSheets, undefined);
    sessionClosed.set(context, true); // a submit that lands before the Flow closes is refused
    return gracefulComplete({ graded: gradedCount.get(context), failed: failedCount.get(context) });
  }
}

/** Start options: the first batch counts as accepted from the moment the session exists. */
export function sessionStartOptions(start: SessionStart): StartFlowOptions {
  return {
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [InitialAttribute.of(acceptedCount, start.sheetIds.length)],
  };
}

/** One marking session. The Flow ID is the session number. */
export class SessionFlow implements Flow<SessionStart> {
  private readonly queueFirstBatch = new QueueFirstBatch();
  private readonly dispatchSheets: DispatchSheets;
  private readonly endSessionIfIdle = new EndSessionIfIdle();

  public constructor(gradings: GradingGateway) {
    this.dispatchSheets = new DispatchSheets(gradings);
  }
  public getFlowType(): string {
    return "MarkingSessionFlow";
  }
  public getSteps(): StepList<SessionStart> {
    return StepList.startStep(this.queueFirstBatch).otherSteps(this.dispatchSheets, this.endSessionIfIdle);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [acceptedCount, startedCount, gradedCount, failedCount, activeGradings, sessionClosed],
      channels: [sheetArrivals, gradingReports],
    };
  }

  /** A scanning station sends one sheet. Full sessions answer "full"; the station sends again later. */
  public submitSheet(context: Context, sheetId: string): RPCResult<SubmitResult> {
    if (sessionClosed.get(context)) return { output: "ended" };
    const waiting = acceptedCount.get(context) - startedCount.get(context);
    if (waiting >= MAX_WAITING_SHEETS) return { output: "full" };
    acceptedCount.set(context, acceptedCount.get(context) + 1);
    sheetArrivals.publish(context, sheetId);
    return { output: "accepted" };
  }

  public reportGrading(context: Context, report: GradingReport): void {
    gradingReports.publish(context, report);
  }

  public getSessionCounts(context: Context): RPCResult<SessionCounts> {
    const accepted = acceptedCount.get(context);
    const started = startedCount.get(context);
    const grading = (activeGradings.get(context) ?? []).length;
    return {
      output: {
        graded: gradedCount.get(context),
        failed: failedCount.get(context),
        grading,
        waiting: accepted - started,
        accepted,
        open: true,
      },
    };
  }
}
declareRPCMethod(SessionFlow, "submitSheet", {
  inputCodec: stringCodec,
  outputCodec: stringCodec,
  lockAttributes: [acceptedCount.lock()],
});
declareRPCMethod(SessionFlow, "reportGrading", { inputCodec: gradingReportCodec });
declareRPCMethod(SessionFlow, "getSessionCounts", { outputCodec: sessionCountsCodec });

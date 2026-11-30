import {
  Attribute,
  Channel,
  Context,
  AsyncContext,
  Flow,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  PersistenceSchema,
  RPCResult,
  Step,
  StepDecision,
  StepList,
  StepOptions,
  Timer,
  Wait,
  gracefulComplete,
  goTo,
  jsonCodec,
  rpc,
  stringCodec,
} from "@superdurable/dex";
import type { DexRuntime } from "./dex-runtime.js";
import { VisitOutcome, visitStatus } from "./home-visit-flow.js";

export interface Applicant {
  readonly name: string;
  readonly email: string;
}

export interface Animal {
  readonly animalId: string;
  readonly name: string;
}

export interface ApplicationRequest {
  readonly applicationNumber: string;
  readonly applicant: Applicant;
  readonly animal: Animal;
}

export interface VisitReport {
  readonly visitNumber: string;
  readonly outcome: VisitOutcome;
}

export interface CounselorDecision {
  readonly decision: "approve" | "decline";
  readonly counselor: string;
  readonly note?: string;
}

export interface WithdrawalRequest {
  readonly reason?: string;
}

export type WithdrawalResult = "withdrawn" | "already-withdrawn" | "ignored-already-decided";
export type DecisionResult = "recorded" | "not-awaiting-decision";

/** Application states. approved, declined and withdrawn are final. */
export type ApplicationStatus = "visit_pending" | "awaiting_decision" | "approved" | "declined" | "withdrawn";

/** How often the application checks the visit itself, in case no report arrived. */
const VISIT_RECONCILE_INTERVAL_MS = 6 * 60 * 60_000;

function decodeObject<T>(typeName: string, required: readonly string[]) {
  return jsonCodec<T>({
    typeName,
    decode: (value) => {
      const candidate = value as Record<string, unknown> | null;
      if (!candidate || required.some((key) => candidate[key] === undefined)) {
        throw new TypeError(`invalid ${typeName}`);
      }
      return candidate as unknown as T;
    },
  });
}

const applicationRequestCodec = decodeObject<ApplicationRequest>("ApplicationRequest", ["applicationNumber", "applicant", "animal"]);
const visitReportCodec = decodeObject<VisitReport>("VisitReport", ["visitNumber", "outcome"]);
const counselorDecisionCodec = decodeObject<CounselorDecision>("CounselorDecision", ["decision", "counselor"]);
const withdrawalRequestCodec = jsonCodec<WithdrawalRequest>({
  typeName: "WithdrawalRequest",
  decode: (value) => ({ reason: (value as WithdrawalRequest | null)?.reason }),
});

export function visitNumberFor(applicationNumber: string): string {
  return `visit-${applicationNumber}`;
}

export function applicationFlowId(applicationNumber: string): string {
  return `application-${applicationNumber}`;
}

export const applicationStatus = new Attribute("application-status", stringCodec);
export const applicationVisitNumber = new Attribute("visit-number", stringCodec);
/** Set only when a withdrawal actually stopped the visit. */
export const stoppedVisitNumber = new Attribute("stopped-visit-number", stringCodec);
export const statusReason = new Attribute("status-reason", stringCodec);
export const decidedBy = new Attribute("decided-by", stringCodec);

const visitReports = new Channel("visit-reports", visitReportCodec);
const counselorDecisions = new Channel("counselor-decisions", counselorDecisionCodec);
const withdrawals = new Channel("withdrawals", withdrawalRequestCodec);

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Start the home visit under its own visit number, unless the applicant already withdrew."
class StartHomeVisit implements Step<ApplicationRequest> {
  public readonly inputCodec = applicationRequestCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "StartHomeVisit";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeLockAttributes: [applicationStatus.lock()],
    };
  }

  public async execute(context: AsyncContext, request: ApplicationRequest): Promise<StepDecision> {
    if (applicationStatus.get(context) === "withdrawn") {
      return goTo(FinishWithdrawal, request);
    }
    const visitNumber = visitNumberFor(request.applicationNumber);
    await this.runtime.client.startFlow(
      this.runtime.homeVisitFlow,
      visitNumber,
      { visitNumber, applicationNumber: request.applicationNumber, applicant: request.applicant, animal: request.animal },
      { requestId: `start-${visitNumber}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW },
    );
    applicationVisitNumber.set(context, visitNumber);
    applicationStatus.set(context, "visit_pending");
    return goTo(AwaitHomeVisitResult, request);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Wait for the home visit result or a withdrawal; a failed visit declines the application."
class AwaitHomeVisitResult implements Step<ApplicationRequest> {
  public readonly inputCodec = applicationRequestCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "AwaitHomeVisitResult";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeLockAttributes: [applicationStatus.lock()],
    };
  }

  public waitFor(_context: Context, _request: ApplicationRequest): Wait {
    return Wait.anyOf(
      withdrawals.forOne(),
      visitReports.forOne(),
      Timer.byDuration(VISIT_RECONCILE_INTERVAL_MS, "visit-reconcile"),
    );
  }

  public async execute(context: AsyncContext, request: ApplicationRequest): Promise<StepDecision> {
    // The withdrawal wins over a simultaneous visit result.
    if (applicationStatus.get(context) === "withdrawn" || withdrawals.results(context).length > 0) {
      return goTo(FinishWithdrawal, request);
    }
    let outcome: VisitOutcome | undefined = visitReports.results(context)[0]?.outcome;
    if (outcome === undefined) {
      outcome = await this.reconcileVisit(visitNumberFor(request.applicationNumber));
      if (outcome === undefined) {
        return goTo(AwaitHomeVisitResult, request);
      }
    }
    if (outcome === "passed") {
      applicationStatus.set(context, "awaiting_decision");
      return goTo(AwaitCounselorDecision, request);
    }
    applicationStatus.set(context, "declined");
    statusReason.set(context, `home visit ${outcome === "timed_out" ? "timed out" : outcome}`);
    return gracefulComplete("declined");
  }

  /** Reads the visit itself when no report arrived. Undefined means: still open or unknown. */
  private async reconcileVisit(visitNumber: string): Promise<VisitOutcome | undefined> {
    const client = this.runtime.client;
    try {
      const [status] = await client.getAttributes(visitNumber, visitStatus);
      if (status === "passed" || status === "failed" || status === "timed_out" || status === "stopped") {
        return status;
      }
      const info = await client.describeFlow(visitNumber);
      // A visit closed by someone else without a result counts as failed.
      return info.status === "running" ? undefined : "failed";
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}

// dex:group group-id:decision group-label:"Counselor decision"
// dex:explanation text:"Wait for the adoption counselor's decision or a withdrawal."
class AwaitCounselorDecision implements Step<ApplicationRequest> {
  public readonly inputCodec = applicationRequestCodec;

  public getStepType(): string {
    return "AwaitCounselorDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [applicationStatus.lock()] };
  }

  public waitFor(_context: Context, _request: ApplicationRequest): Wait {
    return Wait.anyOf(withdrawals.forOne(), counselorDecisions.forOne());
  }

  public execute(context: Context, request: ApplicationRequest): StepDecision {
    if (applicationStatus.get(context) === "withdrawn" || withdrawals.results(context).length > 0) {
      return goTo(FinishWithdrawal, request);
    }
    // The decide RPC already wrote the final status under the same lock.
    return gracefulComplete(applicationStatus.get(context));
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Stop a still-running home visit and record which visit number was stopped."
class FinishWithdrawal implements Step<ApplicationRequest> {
  public readonly inputCodec = applicationRequestCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "FinishWithdrawal";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 10 } };
  }

  public async execute(context: AsyncContext, request: ApplicationRequest): Promise<StepDecision> {
    const visitNumber = visitNumberFor(request.applicationNumber);
    if (await this.stopVisit(visitNumber)) {
      stoppedVisitNumber.set(context, visitNumber);
    }
    return gracefulComplete("withdrawn");
  }

  /** True when the visit was stopped by this withdrawal (now or on an earlier attempt). */
  private async stopVisit(visitNumber: string): Promise<boolean> {
    const client = this.runtime.client;
    try {
      const result = await client.invokeRPCWithOptions(
        this.runtime.homeVisitFlow.stopHomeVisit,
        visitNumber,
        { reason: "application withdrawn" },
        { requestId: `stop:${visitNumber}` },
      );
      return result === "stopped";
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return false; // the visit was never started
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const [status] = await client.getAttributes(visitNumber, visitStatus).catch((readError: unknown) => {
          if (readError instanceof FlowNotFoundError) return [undefined];
          throw readError;
        });
        return status === "stopped";
      }
      throw error;
    }
  }
}

/** One adoption application, identified by `application-<application number>`. */
export class AdoptionApplicationFlow implements Flow<ApplicationRequest> {
  private readonly startHomeVisit: StartHomeVisit;
  private readonly awaitHomeVisitResult: AwaitHomeVisitResult;
  private readonly awaitCounselorDecision = new AwaitCounselorDecision();
  private readonly finishWithdrawal: FinishWithdrawal;

  public constructor(runtime: DexRuntime) {
    this.startHomeVisit = new StartHomeVisit(runtime);
    this.awaitHomeVisitResult = new AwaitHomeVisitResult(runtime);
    this.finishWithdrawal = new FinishWithdrawal(runtime);
  }

  public getFlowType(): string {
    return "AdoptionApplicationFlow";
  }

  public getSteps(): StepList<ApplicationRequest> {
    return StepList.startStep(this.startHomeVisit).otherSteps(
      this.awaitHomeVisitResult,
      this.awaitCounselorDecision,
      this.finishWithdrawal,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicationStatus, applicationVisitNumber, stoppedVisitNumber, statusReason, decidedBy],
      channels: [visitReports, counselorDecisions, withdrawals],
    };
  }

  // dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
  // dex:field attribute-key:visit-number value-type:string editable:false description:"Home visit number"
  // dex:field attribute-key:stopped-visit-number value-type:string editable:false description:"Visit stopped by withdrawal"
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() })
  public GetDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "application-status": applicationStatus.get(context) ?? null,
        "visit-number": applicationVisitNumber.get(context) ?? null,
        "stopped-visit-number": stoppedVisitNumber.get(context) ?? null,
      },
    };
  }

  // dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
  // dex:field attribute-key:visit-number value-type:string editable:false description:"Home visit number"
  // dex:field attribute-key:stopped-visit-number value-type:string editable:false description:"Visit stopped by withdrawal"
  // dex:field attribute-key:status-reason value-type:string editable:false description:"Reason or counselor note" ui-slot:reason
  // dex:field attribute-key:decided-by value-type:string editable:false description:"Deciding counselor"
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() })
  public GetDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "application-status": applicationStatus.get(context) ?? null,
        "visit-number": applicationVisitNumber.get(context) ?? null,
        "stopped-visit-number": stoppedVisitNumber.get(context) ?? null,
        "status-reason": statusReason.get(context) ?? null,
        "decided-by": decidedBy.get(context) ?? null,
      },
    };
  }

  /** Called by the home visit when it ends. Only publishes; the waiting Step applies it. */
  @rpc({ inputCodec: visitReportCodec })
  public recordVisitOutcome(context: Context, report: VisitReport): void {
    if (report.visitNumber !== visitNumberFor(context.flowId.replace(/^application-/, ""))) {
      throw new Error(`unexpected visit ${report.visitNumber}`);
    }
    visitReports.publish(context, report);
  }

  /** The adoption counselor's decision. Accepted only while the application awaits it. */
  @rpc({ inputCodec: counselorDecisionCodec, outputCodec: stringCodec, lockAttributes: [applicationStatus.lock()] })
  public decideApplication(context: Context, decision: CounselorDecision): RPCResult<DecisionResult> {
    if (decision.decision !== "approve" && decision.decision !== "decline") {
      throw new TypeError("decision must be approve or decline");
    }
    if (applicationStatus.get(context) !== "awaiting_decision") {
      return { output: "not-awaiting-decision" };
    }
    applicationStatus.set(context, decision.decision === "approve" ? "approved" : "declined");
    decidedBy.set(context, decision.counselor);
    if (decision.note) statusReason.set(context, decision.note);
    counselorDecisions.publish(context, decision);
    return { output: "recorded" };
  }

  /** The applicant's withdrawal. It wins until the counselor has decided; afterwards it changes nothing. */
  @rpc({ inputCodec: withdrawalRequestCodec, outputCodec: stringCodec, lockAttributes: [applicationStatus.lock()] })
  public withdrawApplication(context: Context, request: WithdrawalRequest): RPCResult<WithdrawalResult> {
    const status = applicationStatus.get(context);
    if (status === "withdrawn") {
      return { output: "already-withdrawn" };
    }
    if (status === "approved" || status === "declined") {
      return { output: "ignored-already-decided" };
    }
    applicationStatus.set(context, "withdrawn");
    if (request.reason) statusReason.set(context, request.reason);
    withdrawals.publish(context, request);
    return { output: "withdrawn" };
  }
}

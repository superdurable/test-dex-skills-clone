import { setTimeout as sleep } from "node:timers/promises";
import {
  Attribute,
  AsyncContext,
  Context,
  FlowNotActiveOrNotFoundError,
  FlowClosingError,
  Flow,
  PersistenceSchema,
  RPCResult,
  Step,
  StepDecision,
  StepList,
  StepOptions,
  StepMovement,
  Timer,
  Wait,
  forceComplete,
  gracefulComplete,
  voidCodec,
  goTo,
  goToMany,
  jsonCodec,
  rpc,
  stringCodec,
  withCancelingSteps,
} from "@superdurable/dex";
import type { DexRuntime } from "./dex-runtime.js";
import type { VisitService } from "./services.js";
import type { Animal, Applicant } from "./adoption-application-flow.js";

export type VisitOutcome = "passed" | "failed" | "timed_out" | "stopped";

/**
 * Start input of a home visit. A partner shelter starts a visit directly and omits
 * `applicationNumber`; then nobody is told about the result.
 */
export interface HomeVisitRequest {
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant: Applicant;
  readonly animal: Animal;
}

interface VisitResultInput {
  readonly result: Exclude<VisitOutcome, "stopped">;
}

export interface StopHomeVisitInput {
  readonly reason: string;
}

export type StopHomeVisitResult = "stopped" | "already-finished";

/** A visit that nobody stops ends on its own after this long. */
export const VISIT_DEADLINE_MS = 21 * 24 * 60 * 60_000;
const POLL_INTERVAL_MS = 10 * 60_000;
const SERVICE_CALL_TIMEOUT_MS = 30_000;
const POLL_STEP_TIMEOUT_MS = VISIT_DEADLINE_MS + 24 * 60 * 60_000;

function decodeVisitRequest(value: unknown): HomeVisitRequest {
  const candidate = value as Partial<HomeVisitRequest> | null;
  if (!candidate || typeof candidate.visitNumber !== "string" || !candidate.applicant || !candidate.animal) {
    throw new TypeError("invalid HomeVisitRequest");
  }
  return candidate as HomeVisitRequest;
}

export const homeVisitRequestCodec = jsonCodec<HomeVisitRequest>({ typeName: "HomeVisitRequest", decode: decodeVisitRequest });
const visitResultInputCodec = jsonCodec<VisitResultInput>({
  typeName: "VisitResultInput",
  decode: (value) => value as VisitResultInput,
});
const stopInputCodec = jsonCodec<StopHomeVisitInput>({ typeName: "StopHomeVisitInput", decode: (v) => v as StopHomeVisitInput });

/** "scheduled" while open; then passed | failed | timed_out | stopped. */
export const visitStatus = new Attribute("visit-status", stringCodec);
const visitRequestAttribute = new Attribute("visit-request", homeVisitRequestCodec);

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Ask the visit service to send a visitor and start the result polling and the 21-day deadline."
class RequestVisit implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public constructor(private readonly visits: VisitService) {}

  public getStepType(): string {
    return "RequestVisit";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: AsyncContext, request: HomeVisitRequest): Promise<StepDecision> {
    await this.visits.requestVisit(request.visitNumber, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS));
    visitRequestAttribute.set(context, request);
    visitStatus.set(context, "scheduled");
    return goToMany(StepMovement.of(AwaitVisitResult, request), StepMovement.of(VisitDeadline, request));
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Poll the visit service in short calls until the visit passes or fails."
class AwaitVisitResult implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public constructor(private readonly visits: VisitService) {}

  public getStepType(): string {
    return "AwaitVisitResult";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: POLL_STEP_TIMEOUT_MS,
      heartbeatTimeoutMs: 30 * 60_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: POLL_STEP_TIMEOUT_MS * 3 },
    };
  }

  public async execute(context: AsyncContext, request: HomeVisitRequest): Promise<StepDecision> {
    while (true) {
      try {
        const verdict = await this.visits.getVisitResult(request.visitNumber, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS));
        if (verdict === "passed" || verdict === "failed") {
          return goTo(RecordVisitResult, { result: verdict });
        }
      } catch (error: unknown) {
        // A failed poll round is retried at the next round; the 21-day deadline bounds the wait.
        if (context.cancellationSignal.aborted) throw error;
      }
      await context.recordHeartbeat("polling");
      await sleep(POLL_INTERVAL_MS, undefined, { signal: context.cancellationSignal });
    }
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"End a visit that nobody stopped after 21 days."
class VisitDeadline implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public getStepType(): string {
    return "VisitDeadline";
  }

  public waitFor(_context: Context, _request: HomeVisitRequest): Wait {
    return Wait.until(Timer.byDuration(VISIT_DEADLINE_MS, "visit-deadline"));
  }

  public execute(_context: Context, _request: HomeVisitRequest): StepDecision {
    return withCancelingSteps(goTo(RecordVisitResult, { result: "timed_out" } as VisitResultInput), AwaitVisitResult);
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Record the visit result unless the visit was stopped first."
class RecordVisitResult implements Step<VisitResultInput> {
  public readonly inputCodec = visitResultInputCodec;

  public getStepType(): string {
    return "RecordVisitResult";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [visitStatus.lock()] };
  }

  public execute(context: Context, input: VisitResultInput): StepDecision {
    if (visitStatus.get(context) !== "scheduled") {
      // Stopped, or the result is already recorded: nothing changes. Let the other work finish.
      return gracefulComplete(visitStatus.get(context));
    }
    visitStatus.set(context, input.result);
    return goTo(ReportVisitOutcome, undefined);
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Tell the adoption application about the recorded result and close the visit."
class ReportVisitOutcome implements Step<void> {
  public readonly inputCodec = voidCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "ReportVisitOutcome";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: Context): Promise<StepDecision> {
    const request = visitRequestAttribute.get(context);
    const outcome = visitStatus.get(context);
    if (request?.applicationNumber) {
      try {
        await this.runtime.client.invokeRPCWithOptions(
          this.runtime.applicationFlow.recordVisitOutcome,
          `application-${request.applicationNumber}`,
          { visitNumber: request.visitNumber, outcome: outcome as VisitOutcome },
          { requestId: `report:${request.visitNumber}` },
        );
      } catch (error: unknown) {
        // A closed application needs no report; the application reconciles from this visit's state anyway.
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      }
    }
    return forceComplete(outcome);
  }
}

// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Cancel the visit request at the visit service so that no visitor is sent."
class CancelVisitRequest implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public constructor(private readonly visits: VisitService) {}

  public getStepType(): string {
    return "CancelVisitRequest";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 10 } };
  }

  public async execute(_context: AsyncContext, request: HomeVisitRequest): Promise<StepDecision> {
    await this.visits.cancelVisit(request.visitNumber, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS));
    return forceComplete("stopped");
  }
}

/**
 * One home visit, identified by its visit number (the Flow ID). The visit team and partner
 * shelters look it up, retry it, and start it directly; the adoption application starts it too.
 */
export class HomeVisitFlow implements Flow<HomeVisitRequest> {
  private readonly requestVisit: RequestVisit;
  private readonly awaitVisitResult: AwaitVisitResult;
  private readonly visitDeadline = new VisitDeadline();
  private readonly recordVisitResult = new RecordVisitResult();
  private readonly reportVisitOutcome: ReportVisitOutcome;
  private readonly cancelVisitRequest: CancelVisitRequest;

  public constructor(visits: VisitService, runtime: DexRuntime) {
    this.requestVisit = new RequestVisit(visits);
    this.awaitVisitResult = new AwaitVisitResult(visits);
    this.reportVisitOutcome = new ReportVisitOutcome(runtime);
    this.cancelVisitRequest = new CancelVisitRequest(visits);
  }

  public getFlowType(): string {
    return "HomeVisitFlow";
  }

  public getSteps(): StepList<HomeVisitRequest> {
    return StepList.startStep(this.requestVisit).otherSteps(
      this.awaitVisitResult,
      this.visitDeadline,
      this.recordVisitResult,
      this.reportVisitOutcome,
      this.cancelVisitRequest,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitStatus, visitRequestAttribute] };
  }

  /**
   * Stops an open visit: no visitor is sent and no result is reported.
   * Safe to repeat: a visit that is already stopped answers "stopped" again.
   */
  @rpc({ inputCodec: stopInputCodec, outputCodec: stringCodec, lockAttributes: [visitStatus.lock()] })
  public stopHomeVisit(context: Context, _input: StopHomeVisitInput): RPCResult<StopHomeVisitResult> {
    const status = visitStatus.get(context);
    if (status === "stopped") {
      return { output: "stopped" };
    }
    if (status !== "scheduled") {
      return { output: "already-finished" };
    }
    visitStatus.set(context, "stopped");
    const request = visitRequestAttribute.get(context);
    return {
      output: "stopped",
      cancelingSteps: [AwaitVisitResult, VisitDeadline],
      nextSteps: [StepMovement.of(CancelVisitRequest, request as HomeVisitRequest)],
    };
  }

  /** Read-only status of the visit. */
  @rpc({ outputCodec: stringCodec })
  public getHomeVisitStatus(context: Context): RPCResult<string> {
    return { output: visitStatus.get(context) ?? "" };
  }
}

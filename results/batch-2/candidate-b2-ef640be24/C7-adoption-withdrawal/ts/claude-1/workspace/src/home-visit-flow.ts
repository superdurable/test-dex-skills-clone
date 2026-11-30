import {
  Attribute, ExecuteFailure, StepList, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { setTimeout as sleep } from "node:timers/promises";
import type { VisitService } from "./services.js";

/** A home visit ends on its own after this long if nobody stops it. */
export const HOME_VISIT_MAX_DURATION_MS = 21 * 24 * 60 * 60_000;
const POLL_INTERVAL_MS = 30_000;
const SERVICE_CALL_TIMEOUT_MS = 10_000;

export interface HomeVisitRequest {
  /** Also the Flow ID: the visit team looks up, retries and stops a visit by this number. */
  readonly visitNumber: string;
  /** Set when an adoption application ordered the visit; partner shelters may omit it. */
  readonly applicationNumber?: string;
}

const homeVisitRequestCodec = jsonCodec<HomeVisitRequest>({
  typeName: "HomeVisitRequest",
  decode: (value) => {
    const candidate = value as Partial<HomeVisitRequest>;
    if (typeof candidate.visitNumber !== "string" || candidate.visitNumber === "") {
      throw new TypeError("invalid HomeVisitRequest");
    }
    return { visitNumber: candidate.visitNumber, applicationNumber: candidate.applicationNumber };
  },
});

/** "in-progress" until the visit ends; then "pass" or "fail". */
export const visitOutcome = new Attribute("visit-outcome", stringCodec);
/** "completed" for a real result, "timed-out" when the 21 days ran out. */
export const visitEndReason = new Attribute("visit-end-reason", stringCodec);

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Asks the visit service for the result until the visit passes or fails."
class AwaitVisitResult implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public constructor(private readonly visits: VisitService) {}

  public getStepType(): string {
    return "AwaitVisitResult";
  }

  public getStepOptions(): StepOptions {
    return {
      // The visit's own 21 day limit, enforced whoever started it. Nothing retries a timeout.
      executeMethodTimeoutMs: HOME_VISIT_MAX_DURATION_MS,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(EndVisitTimedOut),
    };
  }

  public async execute(context: AsyncContext, request: HomeVisitRequest): Promise<StepDecision> {
    visitOutcome.set(context, "in-progress");
    while (!context.cancellationSignal.aborted) {
      try {
        const result = await this.visits.getVisitResult(request.visitNumber, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS));
        if (result !== "pending") {
          visitOutcome.set(context, result);
          visitEndReason.set(context, "completed");
          return gracefulComplete(result);
        }
      } catch {
        // A failing service call is one missed poll; the next round asks again.
      }
      await context.recordHeartbeat("polling");
      await sleep(POLL_INTERVAL_MS, undefined, { signal: context.cancellationSignal }).catch(() => undefined);
    }
    throw new Error("home visit canceled");
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Ends a visit that ran past its 21 days as failed."
class EndVisitTimedOut implements Step<HomeVisitRequest> {
  public readonly inputCodec = homeVisitRequestCodec;

  public getStepType(): string {
    return "EndVisitTimedOut";
  }

  public execute(context: Context): StepDecision {
    visitOutcome.set(context, "fail");
    visitEndReason.set(context, "timed-out");
    return gracefulComplete("fail");
  }
}

/** One home visit. Flow ID = visit number. Stop it with the Client's stopFlow on that ID. */
export class HomeVisitFlow implements Flow<HomeVisitRequest> {
  private readonly awaitVisitResult: AwaitVisitResult;
  private readonly endVisitTimedOut = new EndVisitTimedOut();

  public constructor(visits: VisitService) {
    this.awaitVisitResult = new AwaitVisitResult(visits);
  }

  public getFlowType(): string {
    return "HomeVisitFlow";
  }

  public getSteps(): StepList<HomeVisitRequest> {
    return StepList.startStep(this.awaitVisitResult).otherSteps(this.endVisitTimedOut);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitOutcome, visitEndReason] };
  }
}

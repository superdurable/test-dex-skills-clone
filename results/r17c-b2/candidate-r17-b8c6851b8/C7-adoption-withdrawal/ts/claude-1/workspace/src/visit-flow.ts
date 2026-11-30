import {
  Attribute, Timer, Wait, StepList, booleanCodec, deadEnd, forceComplete, goTo, gracefulComplete, jsonCodec,
  stringCodec, withCancelingSteps,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions, rpc, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
  IdReusePolicy, FlowTimeoutPolicy, StepMovement, InitialAttribute, type StartFlowOptions,
} from "@superdurable/dex";
import { bookVisit, cancelVisit, getVisitStatus } from "./visit-service.js";
import type { AdoptionApplicationFlow } from "./application-flow.js";

/** A visit that nobody stops ends by itself after this long (the visit service allows up to 3 weeks). */
export const VISIT_TIMEOUT_MS = 21 * 24 * 60 * 60 * 1000;

export interface VisitRequest {
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
  /** Flow ID of the adoption application that wants the result; absent for visits started directly. */
  readonly applicationFlowId?: string;
}

export const visitRequestCodec = jsonCodec<VisitRequest>({
  typeName: "VisitRequest",
  decode: (value) => {
    const v = value as Partial<VisitRequest>;
    if (typeof v?.visitNumber !== "string" || !v.visitNumber) throw new TypeError("invalid VisitRequest");
    return v as VisitRequest;
  },
});

interface PollInput { readonly request: VisitRequest; readonly polls: number }
interface OutcomeInput { readonly request: VisitRequest; readonly outcome: string }

const pollCodec = jsonCodec<PollInput>({ typeName: "PollInput", decode: (v) => v as PollInput });
const outcomeCodec = jsonCodec<OutcomeInput>({ typeName: "OutcomeInput", decode: (v) => v as OutcomeInput });

export const visitRequestAttr = new Attribute("visit-request", visitRequestCodec);
/** pass | fail | cancelled | timed_out; absent while the visit is going. */
export const visitOutcomeAttr = new Attribute("visit-outcome", stringCodec);
const stopRequestedAttr = new Attribute("stop-requested", booleanCodec);

export interface StopVisitResult { readonly stopped: boolean; readonly outcome: string }

/** Options every starter of a home visit uses: stable identity, 21-day limit handled by the timeout handler. */
export function visitStartOptions(request: VisitRequest, requestId: string): StartFlowOptions {
  return {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    timeoutMs: VISIT_TIMEOUT_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    attributes: [InitialAttribute.of(visitRequestAttr, request)],
  };
}

const CALL_OPTIONS: StepOptions = { executeMethodTimeoutMs: 60_000 };

class BookVisit implements Step<VisitRequest> {
  public readonly inputCodec = visitRequestCodec;
  public getStepType() { return "BookVisit"; }
  public getStepOptions(): StepOptions { return CALL_OPTIONS; }
  public async execute(context: AsyncContext, request: VisitRequest): Promise<StepDecision> {
    // Same reference on every retry of this booking; a later run of the Flow ID is a new booking.
    await bookVisit(request, `${context.flowId}:${context.runId}`, context.cancellationSignal);
    return goTo(PollVisit, { request, polls: 0 });
  }
}

class PollVisit implements Step<PollInput> {
  public readonly inputCodec = pollCodec;
  public getStepType() { return "PollVisit"; }
  public getStepOptions(): StepOptions { return CALL_OPTIONS; }
  public waitFor(_context: Context, input: PollInput): Wait {
    // 5s, 10s, ... capped at 10 minutes: a visit takes up to 3 weeks.
    const seconds = Math.min(5 * 2 ** Math.min(input.polls, 10), 600);
    return Wait.until(Timer.byDuration(seconds * 1000, "poll"));
  }
  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    const status = await getVisitStatus(input.request.visitNumber, context.cancellationSignal);
    if (status === "scheduled") return goTo(PollVisit, { request: input.request, polls: input.polls + 1 });
    return goTo(RecordOutcome, { request: input.request, outcome: status });
  }
}

class RecordOutcome implements Step<OutcomeInput> {
  public readonly inputCodec = outcomeCodec;
  public getStepType() { return "RecordOutcome"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [visitOutcomeAttr.lock()] }; }
  public execute(context: Context, input: OutcomeInput): StepDecision {
    // A stop that committed first owns the ending (CancelVisit records it).
    if (stopRequestedAttr.get(context) || visitOutcomeAttr.get(context)) return deadEnd();
    visitOutcomeAttr.set(context, input.outcome);
    return goTo(ReportOutcome, input);
  }
}

class CancelVisit implements Step<VisitRequest> {
  public readonly inputCodec = visitRequestCodec;
  public getStepType() { return "CancelVisit"; }
  public getStepOptions(): StepOptions { return CALL_OPTIONS; }
  public async execute(context: AsyncContext, request: VisitRequest): Promise<StepDecision> {
    // Cancels the booking, or, if the booking has not arrived yet, the booking on arrival.
    const status = await cancelVisit(request.visitNumber, context.cancellationSignal);
    const outcome = status === "scheduled" ? "cancelled" : status; // a visit already done keeps its result
    visitOutcomeAttr.set(context, outcome);
    return goTo(ReportOutcome, { request, outcome });
  }
}

export class ReportOutcome implements Step<OutcomeInput> {
  public readonly inputCodec = outcomeCodec;
  public constructor(private readonly flows: () => { client: Client; application: AdoptionApplicationFlow }) {}
  public getStepType() { return "ReportOutcome"; }
  public async execute(context: AsyncContext, input: OutcomeInput): Promise<StepDecision> {
    await reportToApplication(this.flows(), context.flowId, context.runId, input.request, input.outcome);
    return gracefulComplete(input.outcome);
  }
}

async function reportToApplication(
  deps: { client: Client; application: AdoptionApplicationFlow },
  visitFlowId: string, runId: string, request: VisitRequest, outcome: string,
): Promise<void> {
  if (!request.applicationFlowId) return;
  try {
    await deps.client.invokeRPCWithOptions(
      deps.application.recordVisitResult, request.applicationFlowId,
      { visitNumber: request.visitNumber, runId, outcome },
      { requestId: `visit-report:${visitFlowId}:${runId}` },
    );
  } catch (error) {
    // A closed or missing application has nobody to tell; anything else is retried.
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError || error instanceof FlowClosingError) return;
    throw error;
  }
}

export class HomeVisitFlow implements Flow<VisitRequest> {
  private readonly bookVisit = new BookVisit();
  private readonly pollVisit = new PollVisit();
  private readonly recordOutcome = new RecordOutcome();
  private readonly cancelVisit = new CancelVisit();
  private readonly reportOutcome: ReportOutcome;

  public constructor(private readonly deps: () => { client: Client; application: AdoptionApplicationFlow }) {
    this.reportOutcome = new ReportOutcome(deps);
  }

  public getFlowType() { return "HomeVisitFlow"; }

  public getSteps(): StepList<VisitRequest> {
    return StepList.startStep(this.bookVisit).otherSteps(
      this.pollVisit, this.recordOutcome, this.cancelVisit, this.reportOutcome,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitRequestAttr, visitOutcomeAttr, stopRequestedAttr] };
  }

  /** Visit team and applications stop a visit by its visit number: no visitor is sent. */
  @rpc({ inputCodec: stringCodec, outputCodec: jsonCodec<StopVisitResult>(), lockAttributes: [visitOutcomeAttr.lock()] })
  public stopVisit(context: Context, _reason: string): RPCResult<StopVisitResult> {
    const outcome = visitOutcomeAttr.get(context);
    if (outcome) return { output: { stopped: outcome === "cancelled", outcome } };
    const request = visitRequestAttr.get(context)!;
    if (stopRequestedAttr.get(context)) return { output: { stopped: true, outcome: "stopping" } };
    stopRequestedAttr.set(context, true);
    return {
      output: { stopped: true, outcome: "stopping" },
      cancelingSteps: [BookVisit, PollVisit, RecordOutcome],
      nextSteps: [StepMovement.of(CancelVisit, request)],
    };
  }

  /** Read-only view of the visit. */
  @rpc({ outputCodec: jsonCodec<{ request?: VisitRequest; outcome?: string }>() })
  public getVisit(context: Context): RPCResult<{ request?: VisitRequest; outcome?: string }> {
    return { output: { request: visitRequestAttr.get(context), outcome: visitOutcomeAttr.get(context) } };
  }

  /** After 21 days with no stop and no result: cancel at the service and end. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const request = visitRequestAttr.get(context)!;
    const existing = visitOutcomeAttr.get(context);
    let outcome = existing;
    if (!outcome) {
      const status = await cancelVisit(request.visitNumber, context.cancellationSignal);
      outcome = status === "scheduled" || status === "cancelled" ? "timed_out" : status;
      visitOutcomeAttr.set(context, outcome);
    }
    try {
      await reportToApplication(this.deps(), context.flowId, context.runId, request, outcome);
    } catch { /* the application also reconciles from this Flow's status and outcome */ }
    return forceComplete(outcome);
  }
}

import {
  Attribute, deadEnd, ExecuteFailure, FlowTimeoutPolicy, forceComplete, goTo,
  IdReusePolicy, InitialAttribute, jsonCodec, rpc, StepList, StepMovement, Timer,
  voidCodec, Wait, withCancelingSteps,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, StartFlowOptions,
  Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import type { ProviderStatus, VisitService } from "./visit-service.js";

export interface VisitRequest {
  visitNumber: string;
  applicationNumber?: string;
  applicant?: string;
  animal?: string;
}

export const VISIT_TIMEOUT_MS = 21 * 24 * 60 * 60 * 1_000;
const POLL_MS = 2_000;
const providerOptions: StepOptions = {
  executeMethodTimeoutMs: 20_000,
  executeRetry: { totalDurationMs: VISIT_TIMEOUT_MS },
};

export type VisitOutcome = "pass" | "fail" | "cancelled" | "expired";

export interface VisitState extends VisitRequest {
  status: "booking" | "scheduled" | "stopping" | VisitOutcome;
  stopReason?: "requested" | "deadline";
  previousRunId?: string;
}

export interface VisitSnapshot extends VisitState {
  runId: string;
}

export const visitState = new Attribute("visitState", jsonCodec<VisitState>());
const stateLock = [visitState.lock()];
const observationCodec = jsonCodec<{ status: ProviderStatus }>();
type Cancellation = { bookingUnconfirmed: boolean };
const cancellationCodec = jsonCodec<Cancellation>();

function bookingReference(context: Context): string {
  return `dex-home-visit:${context.runId}`;
}

export function visitFlowId(visitNumber: string): string {
  return "home-visit-" + Buffer.from(visitNumber).toString("base64url");
}

export function visitStartOptions(
  visit: VisitRequest, requestId: string, previousRunId?: string,
): StartFlowOptions {
  return {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: previousRunId ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: VISIT_TIMEOUT_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { lockAttributes: stateLock },
    attributes: [InitialAttribute.of(visitState, { ...visit, status: "booking", previousRunId })],
  };
}

export function isVisitOutcome(status: VisitState["status"]): status is VisitOutcome {
  return status === "pass" || status === "fail" || status === "cancelled" || status === "expired";
}

function requireVisit(context: Context): VisitState {
  const state = visitState.get(context);
  if (!state) throw new Error("Home visit state is missing");
  return state;
}

// dex:group group-id:booking group-label:"Book home visit"
// dex:explanation text:"Book using the run ID as the provider's stable booking reference."
class BookVisit implements Step<VisitRequest> {
  readonly inputCodec = jsonCodec<VisitRequest>();
  constructor(private readonly service: VisitService) {}
  getStepType() { return "BookVisit"; }
  getStepOptions() { return providerOptions; }

  async execute(context: AsyncContext, visit: VisitRequest): Promise<StepDecision> {
    const status = await this.service.book(visit, bookingReference(context), context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:poll group-label:"Check visit progress"
// dex:explanation text:"Wait on a durable timer before checking the provider's status."
class PollVisit implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly service: VisitService) {}
  getStepType() { return "PollVisit"; }
  getStepOptions() { return providerOptions; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(POLL_MS, "visit-poll")); }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const { visitNumber } = requireVisit(context);
    const status = await this.service.status(visitNumber, context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:record group-label:"Record visit status"
// dex:explanation text:"Record the provider result unless a stop already took effect."
class RecordVisitStatus implements Step<{ status: ProviderStatus }> {
  readonly inputCodec = observationCodec;
  getStepType() { return "RecordVisitStatus"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: stateLock }; }

  execute(context: Context, { status }: { status: ProviderStatus }): StepDecision {
    const state = requireVisit(context);
    if (state.status === "stopping") return deadEnd();
    if (state.status !== status) visitState.set(context, { ...state, status });
    if (status === "scheduled") return goTo(PollVisit, undefined);
    return forceComplete({ status });
  }
}

// dex:group group-id:cancel group-label:"Cancel provider visit"
// dex:explanation text:"Cancel the scheduled visit and retain the status the provider confirms."
class CancelVisit implements Step<Cancellation> {
  readonly inputCodec = cancellationCodec;
  constructor(private readonly service: VisitService) {}
  getStepType() { return "CancelVisit"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 55_000,
      executeRetry: { totalDurationMs: 5 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryCancellation),
    };
  }

  async execute(context: AsyncContext, { bookingUnconfirmed }: Cancellation): Promise<StepDecision> {
    const state = requireVisit(context);
    const signal = context.cancellationSignal;
    let providerStatus = await this.service.cancel(state.visitNumber, signal);

    if (bookingUnconfirmed) {
      // Bind any pre-booking cancellation to this run's reference before allowing a retry.
      // This also settles an in-flight booking whose Step result was cancelled by the stop.
      await this.service.book(state, bookingReference(context), signal);
      providerStatus = await this.service.status(state.visitNumber, signal);
      if (providerStatus === "scheduled") {
        providerStatus = await this.service.cancel(state.visitNumber, signal);
      }
    }

    if (providerStatus === "scheduled") throw new Error("Provider still reports a scheduled visit");
    const status = providerStatus === "cancelled" && state.stopReason === "deadline"
      ? "expired" : providerStatus;
    visitState.set(context, { ...state, status });
    return forceComplete({ status });
  }
}

// dex:group group-id:retry-cancel group-label:"Retry cancellation"
// dex:explanation text:"Keep provider cancellation pending through a prolonged outage."
class RetryCancellation implements Step<Cancellation> {
  readonly inputCodec = cancellationCodec;
  getStepType() { return "RetryCancellation"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000, "cancel-retry")); }
  execute(_context: Context, request: Cancellation): StepDecision { return goTo(CancelVisit, request); }
}

export class HomeVisitFlow implements Flow<VisitRequest> {
  private readonly book: BookVisit;
  private readonly poll: PollVisit;
  private readonly record = new RecordVisitStatus();
  private readonly cancel: CancelVisit;
  private readonly retryCancellation = new RetryCancellation();

  constructor(service: VisitService) {
    this.book = new BookVisit(service);
    this.poll = new PollVisit(service);
    this.cancel = new CancelVisit(service);
  }

  getFlowType() { return "HomeVisit"; }

  getSteps(): StepList<VisitRequest> {
    return StepList.startStep(this.book).otherSteps(
      this.poll, this.record, this.cancel, this.retryCancellation,
    );
  }

  getPersistenceSchema(): PersistenceSchema { return { attributes: [visitState] }; }

  @rpc({ outputCodec: jsonCodec<VisitSnapshot>() })
  readVisit(context: Context): RPCResult<VisitSnapshot> {
    return { output: { ...requireVisit(context), runId: context.runId } };
  }

  @rpc({ outputCodec: jsonCodec<VisitState>(), lockAttributes: stateLock })
  stopVisit(context: Context): RPCResult<VisitState> {
    const state = requireVisit(context);
    if (isVisitOutcome(state.status) || state.status === "stopping") return { output: state };

    const stopping: VisitState = { ...state, status: "stopping", stopReason: "requested" };
    visitState.set(context, stopping);
    return {
      output: stopping,
      cancelingSteps: [BookVisit, PollVisit, RecordVisitStatus],
      nextSteps: [StepMovement.of(CancelVisit, { bookingUnconfirmed: state.status === "booking" })],
    };
  }

  handleTimeout(context: Context): StepDecision {
    const state = requireVisit(context);
    if (state.status === "stopping" || isVisitOutcome(state.status)) return deadEnd();

    visitState.set(context, { ...state, status: "stopping", stopReason: "deadline" });
    return withCancelingSteps(
      goTo(CancelVisit, { bookingUnconfirmed: state.status === "booking" }), BookVisit, PollVisit, RecordVisitStatus,
    );
  }
}

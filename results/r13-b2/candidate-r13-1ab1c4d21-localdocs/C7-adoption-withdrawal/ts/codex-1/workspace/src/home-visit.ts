import {
  Attribute, ExecuteFailure, IdReusePolicy, InitialAttribute, StepList, StepMovement,
  Timer, Wait, deadEnd, declareRPCMethod, forceComplete, forceFail, goTo, jsonCodec, withCancelingSteps,
} from "@superdurable/dex";
import type { Client, Context, Flow, RPCResult, Step, StepDecision, StepOptions } from "@superdurable/dex";
import type { ProviderStatus, VisitDetails, VisitService } from "./visit-service.js";

export const VISIT_LIMIT_MS = 21 * 24 * 60 * 60 * 1_000;
type StopReason = "requested" | "deadline" | "service_error";
export type VisitOutcome = "pass" | "fail" | "cancelled" | "timed_out" | "error";
export type VisitStatus = "booking" | "scheduled" | "stopping" | VisitOutcome;

export interface VisitState extends VisitDetails {
  requestId: string;
  status: VisitStatus;
  stopReason?: StopReason;
  cancellationConfirmed?: boolean;
}

const visitState = new Attribute("homeVisit", jsonCodec<VisitState>());
const visitLock = visitState.lock();
const transitionOptions = { executeLockAttributes: [visitLock] };
const serviceOptions = {
  executeMethodTimeoutMs: 30_000,
  executeRetry: { maximumAttempts: 5, maximumIntervalMs: 10_000 },
};

export function visitOutcome(status: VisitStatus): VisitOutcome | undefined {
  if (status !== "booking" && status !== "scheduled" && status !== "stopping") return status;
}

export function visitFlowId(visitNumber: string) {
  return `home-visit-${visitNumber}`;
}

function bookingReference(context: Context) {
  return `home-visit:${context.runId}`;
}

// dex:group group-id:booking group-label:"Book and monitor"
// dex:explanation text:"Book the home visit using this run's stable booking reference."
class BookVisit implements Step<void> {
  constructor(private readonly service: VisitService) {}
  getStepType() { return "BookVisit"; }
  getStepOptions(): StepOptions {
    return { ...serviceOptions, executeFailure: ExecuteFailure.proceedTo(RecoverVisit) };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = visitState.get(context);
    if (state.status !== "booking") return deadEnd();
    const status = await this.service.book(state, bookingReference(context), context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:booking group-label:"Book and monitor"
// dex:explanation text:"Wait durably between checks for the provider's latest visit status."
class PollVisit implements Step<void> {
  constructor(private readonly service: VisitService, private readonly intervalMs: number) {}
  getStepType() { return "PollVisit"; }
  getStepOptions(): StepOptions {
    return { ...serviceOptions, executeFailure: ExecuteFailure.proceedTo(RecoverVisit) };
  }

  waitFor() {
    return Wait.until(Timer.byDuration(this.intervalMs, "visit-poll"));
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = visitState.get(context);
    if (state.status !== "scheduled") return deadEnd();
    const status = await this.service.status(state.visitNumber, context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:booking group-label:"Book and monitor"
// dex:explanation text:"Record the outcome or schedule another check while the visit is active."
class RecordVisitStatus implements Step<{ status: ProviderStatus }> {
  getStepType() { return "RecordVisitStatus"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context, { status }: { status: ProviderStatus }): StepDecision {
    const state = visitState.get(context);
    if (state.status !== "booking" && state.status !== "scheduled") return deadEnd();
    visitState.set(context, { ...state, status });
    if (status === "scheduled") return goTo(PollVisit, undefined);
    return forceComplete({ visitNumber: state.visitNumber, status });
  }
}

// dex:group group-id:stop group-label:"Stop the visit"
// dex:explanation text:"Cancel an uncertain booking after provider calls exhaust their retries."
class RecoverVisit implements Step<void> {
  getStepType() { return "RecoverVisit"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context) {
    const state = visitState.get(context);
    if (state.status !== "booking" && state.status !== "scheduled") return deadEnd();
    visitState.set(context, { ...state, status: "stopping", stopReason: "service_error" });
    return goTo(CancelVisit, undefined);
  }
}

// dex:group group-id:stop group-label:"Stop the visit"
// dex:explanation text:"Cancel with the provider and settle any booking still in flight for this run."
class CancelVisit implements Step<void> {
  constructor(private readonly service: VisitService) {}
  getStepType() { return "CancelVisit"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      executeFailure: ExecuteFailure.proceedTo(RecordCancellationFailure),
    };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = visitState.get(context);
    const signal = context.cancellationSignal;
    await this.service.cancel(state.visitNumber, signal);
    // The first cancellation can refer to an earlier run's terminal booking.
    // Settle this run's reference, then cancel whatever that booking left active.
    await this.service.book(state, bookingReference(context), signal);
    const status = await this.service.cancel(state.visitNumber, signal);
    if (status === "scheduled") throw new Error("Visit cancellation is not confirmed");
    return goTo(RecordCancellation, { status });
  }
}

// dex:group group-id:stop group-label:"Stop the visit"
// dex:explanation text:"Persist the final result after the provider confirms cancellation or completion."
class RecordCancellation implements Step<{ status: Exclude<ProviderStatus, "scheduled"> }> {
  getStepType() { return "RecordCancellation"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context, result: { status: Exclude<ProviderStatus, "scheduled"> }) {
    const state = visitState.get(context);
    let status: VisitOutcome = result.status;
    if (status === "cancelled" && state.stopReason === "deadline") status = "timed_out";
    if (status === "cancelled" && state.stopReason === "service_error") status = "error";
    visitState.set(context, {
      ...state, status, cancellationConfirmed: result.status === "cancelled",
    });
    return forceComplete({ visitNumber: state.visitNumber, status });
  }
}

// dex:group group-id:stop group-label:"Stop the visit"
// dex:explanation text:"Expose cancellation failure if the provider never confirms the stop."
class RecordCancellationFailure implements Step<void> {
  getStepType() { return "RecordCancellationFailure"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context) {
    const state = visitState.get(context);
    visitState.set(context, { ...state, status: "error", cancellationConfirmed: false });
    return forceFail("Home visit cancellation could not be confirmed");
  }
}

export class HomeVisitFlow implements Flow<void> {
  private readonly book: BookVisit;
  private readonly poll: PollVisit;
  private readonly recordStatus = new RecordVisitStatus();
  private readonly recover = new RecoverVisit();
  private readonly cancel: CancelVisit;
  private readonly recordCancellation = new RecordCancellation();
  private readonly recordCancellationFailure = new RecordCancellationFailure();

  constructor(service: VisitService, pollIntervalMs: number) {
    this.book = new BookVisit(service);
    this.poll = new PollVisit(service, pollIntervalMs);
    this.cancel = new CancelVisit(service);
  }

  getFlowType() { return "HomeVisit"; }
  getPersistenceSchema() { return { attributes: [visitState] }; }

  getSteps() {
    return StepList.startStep<void>(this.book).otherSteps(
      this.poll, this.recordStatus, this.recover, this.cancel,
      this.recordCancellation, this.recordCancellationFailure,
    );
  }

  handleTimeout(context: Context) {
    const state = visitState.get(context);
    if (state.status !== "scheduled" && state.status !== "booking") return deadEnd();
    visitState.set(context, { ...state, status: "stopping", stopReason: "deadline" });
    return withCancelingSteps(goTo(CancelVisit, undefined), BookVisit, PollVisit, RecordVisitStatus, RecoverVisit);
  }

  readRun(context: Context): RPCResult<VisitState & { runId: string }> {
    return { output: { ...visitState.get(context), runId: context.runId } };
  }

  stop(context: Context): RPCResult<{ accepted: boolean }> {
    const state = visitState.get(context);
    if (state.status === "stopping") return { output: { accepted: true } };
    if (visitOutcome(state.status)) return { output: { accepted: false } };
    visitState.set(context, { ...state, status: "stopping", stopReason: "requested" });
    return {
      output: { accepted: true },
      cancelingSteps: [BookVisit, PollVisit, RecordVisitStatus, RecoverVisit],
      nextSteps: [StepMovement.of(CancelVisit, undefined)],
    };
  }
}

declareRPCMethod(HomeVisitFlow, "readRun");
declareRPCMethod(HomeVisitFlow, "stop", { lockAttributes: [visitLock] });

export function startVisit(
  client: Client,
  flow: HomeVisitFlow,
  visit: VisitDetails,
  requestId: string,
  allowRetry = false,
) {
  return client.startFlow(flow, visitFlowId(visit.visitNumber), undefined, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: allowRetry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: VISIT_LIMIT_MS,
    timeoutHandlerOptions: { lockAttributes: [visitLock] },
    attributes: [InitialAttribute.of(visitState, { ...visit, requestId, status: "booking" })],
  });
}

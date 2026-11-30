import {
  Attribute, ExecuteFailure, FlowAlreadyStartedError, FlowTimeoutPolicy, IdReusePolicy,
  InitialAttribute, StepList, StepMovement, Timer, Wait, booleanCodec, deadEnd,
  declareRPCMethod, forceComplete, forceFail, goTo, jsonCodec, voidCodec, withCancelingSteps,
  type AsyncContext, type Client, type Context, type Flow, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { pollDelay, VISIT_LIMIT_MS } from "./timing.js";
import { VisitService, type ProviderStatus } from "./visit-service.js";

export interface VisitInput {
  visitNumber: string;
  applicationNumber?: string;
  applicant?: string;
  animal?: string;
  awaitActivation?: boolean;
}

type StopReason = "stop" | "timeout" | "service_error";
type VisitOutcome = "pass" | "fail" | "cancelled" | "timed_out" | "service_error" | "cancellation_failed";

export type VisitState =
  | { status: "held" | "booking" | "scheduled" }
  | { status: "stopping"; reason: StopReason }
  | { status: VisitOutcome; providerStatus?: ProviderStatus };

interface CancelInput {
  reason: StopReason;
  bookingUncertain: boolean;
}

const visitInputCodec = jsonCodec<VisitInput>({ typeName: "VisitInput" });
const providerStatusCodec = jsonCodec<{ status: ProviderStatus }>({ typeName: "VisitProviderResult" });
const cancelInputCodec = jsonCodec<CancelInput>({ typeName: "CancelVisitInput" });

export const visitDetails = new Attribute("visit_details", visitInputCodec);
export const visitState = new Attribute("visit_state", jsonCodec<VisitState>()).writesRequireLock();

function currentVisit(context: Context): VisitInput {
  const details = visitDetails.get(context);
  if (!details) throw new Error("Missing home visit details");
  return details;
}

function bookingReference(context: Context): string {
  return `home-visit:${context.runId}`;
}

export function visitFlowId(visitNumber: string): string {
  return `home-visit.${visitNumber}`;
}

export function sameVisit(a: VisitInput, b: VisitInput): boolean {
  return a.visitNumber === b.visitNumber && a.applicationNumber === b.applicationNumber
    && a.applicant === b.applicant && a.animal === b.animal;
}

export function startHomeVisit(
  client: Client, flow: HomeVisitFlow, input: VisitInput, requestId: string, reopen = false,
): Promise<string> {
  return client.startFlow(flow, visitFlowId(input.visitNumber), input, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: reopen ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: VISIT_LIMIT_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { lockAttributes: [visitState.lock()] },
    attributes: [InitialAttribute.of(visitDetails, input), InitialAttribute.of(visitState, { status: "held" })],
  });
}

export async function claimHomeVisit(
  client: Client, flow: HomeVisitFlow, input: VisitInput, requestId: string,
): Promise<string | undefined> {
  try {
    return await startHomeVisit(client, flow, input, requestId);
  } catch (error) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error;
    const flowId = visitFlowId(input.visitNumber);
    const existing = await client.describeFlow(flowId);
    const [details] = await client.getFlowRunAttributes(flowId, existing.runId, visitDetails);
    return existing.flowType === flow.getFlowType() && details && sameVisit(details, input)
      ? existing.runId
      : undefined;
  }
}

// dex:group group-id:booking group-label:"Book home visit"
// dex:explanation text:"Start booking a direct visit or wait for its application to activate it."
class InitializeVisit implements Step<VisitInput> {
  readonly inputCodec = visitInputCodec;
  getStepType() { return "InitializeVisit"; }
  getStepOptions() { return { executeLockAttributes: [visitState.lock()] }; }

  execute(context: Context, input: VisitInput): StepDecision {
    if (input.awaitActivation || visitState.get(context)?.status !== "held") return deadEnd();
    visitState.set(context, { status: "booking" });
    return goTo(BookVisit, undefined);
  }
}

// dex:group group-id:book-provider group-label:"Reserve with visit service"
// dex:explanation text:"Book the provider visit using a reference that is stable for this run."
class BookVisit implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly service: VisitService) {}
  getStepType() { return "BookVisit"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecoverVisit),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const status = await this.service.book(currentVisit(context), bookingReference(context), context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:poll group-label:"Check visit outcome"
// dex:explanation text:"Check the provider for pass, fail, or cancellation on a durable timer."
class PollVisitService implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly service: VisitService) {}
  getStepType() { return "PollVisitService"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecoverVisit),
    };
  }

  waitFor(context: Context): Wait {
    return Wait.until(Timer.byDuration(pollDelay(context.flowStartedAt), "provider-status"));
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const status = await this.service.status(currentVisit(context).visitNumber, context.cancellationSignal);
    return goTo(RecordVisitStatus, { status });
  }
}

// dex:group group-id:record group-label:"Record visit outcome"
// dex:explanation text:"Persist the provider state unless cancellation has already started."
class RecordVisitStatus implements Step<{ status: ProviderStatus }> {
  readonly inputCodec = providerStatusCodec;
  getStepType() { return "RecordVisitStatus"; }
  getStepOptions() { return { executeLockAttributes: [visitState.lock()] }; }

  execute(context: Context, { status }: { status: ProviderStatus }): StepDecision {
    const phase = visitState.get(context)?.status;
    if (phase !== "booking" && phase !== "scheduled") return deadEnd();
    if (status === "scheduled") {
      visitState.set(context, { status });
      return goTo(PollVisitService, undefined);
    }
    visitState.set(context, { status, providerStatus: status });
    return forceComplete(status);
  }
}

// dex:group group-id:recover group-label:"Recover provider work"
// dex:explanation text:"Start cancellation after a booking or status check exhausts its retries."
class RecoverVisit implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "RecoverVisit"; }
  getStepOptions() { return { executeLockAttributes: [visitState.lock()] }; }

  execute(context: Context): StepDecision {
    const phase = visitState.get(context)?.status;
    if (phase !== "booking" && phase !== "scheduled") return deadEnd();
    visitState.set(context, { status: "stopping", reason: "service_error" });
    return goTo(CancelVisit, { reason: "service_error", bookingUncertain: phase === "booking" });
  }
}

// dex:group group-id:cancel group-label:"Cancel provider visit"
// dex:explanation text:"Cancel the visit and reconcile a booking that might still be in flight."
class CancelVisit implements Step<CancelInput> {
  readonly inputCodec = cancelInputCodec;
  constructor(private readonly service: VisitService) {}
  getStepType() { return "CancelVisit"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 35_000,
      heartbeatTimeoutMs: 35_000,
      executeRetry: { totalDurationMs: 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordCancellationFailure),
    };
  }

  async execute(context: AsyncContext, input: CancelInput): Promise<StepDecision> {
    const details = currentVisit(context);
    const signal = context.cancellationSignal;
    let providerStatus = await this.service.cancel(details.visitNumber, signal);
    if (input.bookingUncertain) {
      // Settle the same reference before closing, so a late attempt cannot leave a new booking.
      await this.service.book(details, bookingReference(context), signal);
      providerStatus = await this.service.cancel(details.visitNumber, signal);
    }
    if (providerStatus === "scheduled") throw new Error("Visit cancellation is unconfirmed");

    let status: VisitOutcome = providerStatus;
    if (providerStatus === "cancelled" && input.reason === "timeout") status = "timed_out";
    if (providerStatus === "cancelled" && input.reason === "service_error") status = "service_error";
    return goTo(FinishVisit, { status, providerStatus });
  }
}

// dex:group group-id:cancel-failure group-label:"Record cancellation failure"
// dex:explanation text:"Expose a cancellation that the provider did not confirm within the retry budget."
class RecordCancellationFailure implements Step<CancelInput> {
  readonly inputCodec = cancelInputCodec;
  getStepType() { return "RecordCancellationFailure"; }
  getStepOptions() { return { executeLockAttributes: [visitState.lock()] }; }

  execute(context: Context): StepDecision {
    visitState.set(context, { status: "cancellation_failed" });
    return forceFail("Visit service did not confirm cancellation");
  }
}

interface VisitCompletion {
  status: VisitOutcome;
  providerStatus?: ProviderStatus;
}
const visitCompletionCodec = jsonCodec<VisitCompletion>({ typeName: "VisitCompletion" });

// dex:group group-id:finish group-label:"Close home visit"
// dex:explanation text:"Close the visit with the recorded cancellation or deadline outcome."
class FinishVisit implements Step<VisitCompletion> {
  readonly inputCodec = visitCompletionCodec;
  getStepType() { return "FinishVisit"; }
  getStepOptions() { return { executeLockAttributes: [visitState.lock()] }; }

  execute(context: Context, outcome: VisitCompletion): StepDecision {
    visitState.set(context, outcome);
    return forceComplete(outcome.status);
  }
}

export class HomeVisitFlow implements Flow<VisitInput> {
  private readonly initialize = new InitializeVisit();
  private readonly book: BookVisit;
  private readonly poll: PollVisitService;
  private readonly record = new RecordVisitStatus();
  private readonly recover = new RecoverVisit();
  private readonly cancel: CancelVisit;
  private readonly cancellationFailure = new RecordCancellationFailure();
  private readonly finish = new FinishVisit();

  constructor(service: VisitService) {
    this.book = new BookVisit(service);
    this.poll = new PollVisitService(service);
    this.cancel = new CancelVisit(service);
  }

  getFlowType() { return "HomeVisitFlow"; }

  getSteps(): StepList<VisitInput> {
    return StepList.startStep(this.initialize).otherSteps(
      this.book, this.poll, this.record, this.recover, this.cancel, this.cancellationFailure, this.finish,
    );
  }

  getPersistenceSchema() { return { attributes: [visitDetails, visitState] }; }

  activate(context: Context): RPCResult<boolean> {
    if (visitState.get(context)?.status !== "held") return { output: false };
    visitState.set(context, { status: "booking" });
    return { output: true, nextSteps: [StepMovement.of(BookVisit, undefined)] };
  }

  stop(context: Context): RPCResult<boolean> {
    const phase = visitState.get(context)?.status;
    if (phase === "stopping") return { output: true };
    if (phase !== "held" && phase !== "booking" && phase !== "scheduled") return { output: false };
    visitState.set(context, { status: "stopping", reason: "stop" });
    if (phase === "held") {
      return {
        output: true,
        nextSteps: [StepMovement.of(FinishVisit, { status: "cancelled" })],
        cancelingSteps: [InitializeVisit],
      };
    }
    return {
      output: true,
      nextSteps: [StepMovement.of(CancelVisit, { reason: "stop", bookingUncertain: phase === "booking" })],
      cancelingSteps: [InitializeVisit, BookVisit, PollVisitService, RecordVisitStatus, RecoverVisit],
    };
  }

  handleTimeout(context: AsyncContext): StepDecision {
    const phase = visitState.get(context)?.status;
    if (phase === "held") {
      visitState.set(context, { status: "timed_out" });
      return forceComplete("timed_out");
    }
    if (phase !== "booking" && phase !== "scheduled") return deadEnd();
    visitState.set(context, { status: "stopping", reason: "timeout" });
    return withCancelingSteps(
      goTo(CancelVisit, { reason: "timeout", bookingUncertain: phase === "booking" }),
      BookVisit, PollVisitService, RecordVisitStatus, RecoverVisit,
    );
  }
}

declareRPCMethod(HomeVisitFlow, "activate", { lockAttributes: [visitState.lock()], outputCodec: booleanCodec });
declareRPCMethod(HomeVisitFlow, "stop", { lockAttributes: [visitState.lock()], outputCodec: booleanCodec });

import {
  Attribute, booleanCodec, Client, Codec, Context, Flow, FlowTimeoutPolicy, forceComplete, goTo,
  IdReusePolicy, InitialAttribute, jsonCodec, PersistenceSchema, rpc, RPCResult, Step, StepDecision,
  StepList, StepMovement, stringCodec, Timer, Wait,
} from "@superdurable/dex";
import { pollDelay, stableKey, visitCodec, visitFlowId } from "./domain.js";
import { ProviderStatus, VisitService } from "./visit-service.js";

export interface Visit {
  visitNumber: string;
  applicationNumber?: string;
  applicant?: string;
  animal?: string;
}

const VISIT_DURATION_MS = 21 * 24 * 60 * 60 * 1_000;

type VisitState = {
  visit: Visit;
  startedAt: number;
  status: "booking" | "stopping" | ProviderStatus;
  stopRequestedBy?: string;
};

export const visitState = new Attribute("visit-state", jsonCodec<VisitState>());

function bookingReference(context: Context): string {
  return `home-visit-${stableKey([context.flowId, context.runId])}`;
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Book the visit using a stable reference for this run."
class BookVisit implements Step<Visit> {
  readonly inputCodec = visitCodec;

  constructor(private readonly service: VisitService) {}

  getStepType() { return "BookVisit"; }

  async execute(context: Context, visit: Visit): Promise<StepDecision> {
    const status = await this.service.book(visit, bookingReference(context), context.cancellationSignal);
    return goTo(RecordVisitStatus, status);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Check the provider status after a durable delay."
class PollVisit implements Step<void> {
  constructor(private readonly service: VisitService) {}

  getStepType() { return "PollVisit"; }

  waitFor(context: Context): Wait {
    return Wait.until(Timer.byDuration(pollDelay(visitState.get(context)!.startedAt), "poll-visit"));
  }

  async execute(context: Context): Promise<StepDecision> {
    const { visit } = visitState.get(context)!;
    const status = await this.service.status(visit.visitNumber, context.cancellationSignal);
    return goTo(RecordVisitStatus, status);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Store the visit status and close the run when the visit has ended."
class RecordVisitStatus implements Step<ProviderStatus> {
  readonly inputCodec = stringCodec as Codec<ProviderStatus>;

  getStepType() { return "RecordVisitStatus"; }

  getStepOptions() {
    return { executeLockAttributes: [visitState.lock()] };
  }

  execute(context: Context, status: ProviderStatus): StepDecision {
    const state = visitState.get(context)!;
    visitState.set(context, { ...state, status });
    if (status === "scheduled") return goTo(PollVisit, undefined);
    return forceComplete({ status });
  }
}

// dex:group group-id:stop group-label:"Stop visit"
// dex:explanation text:"Cancel the booking and settle its reference before the visit number can be retried."
class CancelVisit implements Step<{ sealBooking: boolean }> {
  constructor(private readonly service: VisitService) {}

  getStepType() { return "CancelVisit"; }

  async execute(context: Context, input: { sealBooking: boolean }): Promise<StepDecision> {
    const state = visitState.get(context)!;
    const { visit } = state;
    let status = await this.service.cancel(visit.visitNumber, context.cancellationSignal);

    if (input?.sealBooking ?? true) {
      // Settle a possible pre-booking cancellation against this run's reference.
      // A delayed replay of that reference cannot start a later booking.
      await this.service.book(visit, bookingReference(context), context.cancellationSignal);
      status = await this.service.cancel(visit.visitNumber, context.cancellationSignal);
    }

    if (status === "scheduled") throw new Error("Visit service has not confirmed cancellation");
    visitState.set(context, { ...state, status });
    return forceComplete({ status });
  }
}

export class HomeVisitFlow implements Flow<Visit> {
  private readonly bookVisit: BookVisit;
  private readonly pollVisit: PollVisit;
  private readonly recordVisitStatus = new RecordVisitStatus();
  private readonly cancelVisit: CancelVisit;

  constructor(service: VisitService) {
    this.bookVisit = new BookVisit(service);
    this.pollVisit = new PollVisit(service);
    this.cancelVisit = new CancelVisit(service);
  }

  getFlowType() { return "HomeVisitFlow"; }

  getSteps(): StepList<Visit> {
    return StepList.startStep(this.bookVisit).otherSteps(
      this.pollVisit, this.recordVisitStatus, this.cancelVisit,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitState] };
  }

  @rpc({})
  readVisit(context: Context): RPCResult<VisitState> {
    return { output: visitState.get(context)! };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec, lockAttributes: [visitState.lock()] })
  stopVisit(context: Context, requestedBy: string): RPCResult<boolean> {
    const state = visitState.get(context)!;
    if (state.status === "stopping") return { output: true };
    if (state.status !== "booking" && state.status !== "scheduled") return { output: false };

    visitState.set(context, { ...state, status: "stopping", stopRequestedBy: requestedBy });
    return {
      output: true,
      cancelingSteps: [BookVisit, PollVisit, RecordVisitStatus],
      nextSteps: [StepMovement.of(CancelVisit, { sealBooking: state.status === "booking" })],
    };
  }
}

export function startVisit(
  client: Client, flow: HomeVisitFlow, visit: Visit, requestId: string, retry = false,
): Promise<string> {
  return client.startFlow(flow, visitFlowId(visit.visitNumber), visit, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: retry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: VISIT_DURATION_MS,
    timeoutPolicy: FlowTimeoutPolicy.FAIL,
    attributes: [InitialAttribute.of(visitState, { visit, startedAt: Date.now(), status: "booking" })],
  });
}

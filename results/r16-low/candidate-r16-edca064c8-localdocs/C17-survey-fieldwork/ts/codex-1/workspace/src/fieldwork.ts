import {
  Attribute, Channel, ExecuteFailure, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowTimeoutPolicy, IdReusePolicy,
  InitialAttribute, StepList, StepMovement, Timer, Wait, deadEnd, declareRPCMethod,
  forceComplete, goTo, goToMany, jsonCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { fieldworkId, fieldworkRequest, requestKey, type FieldworkRequest, type Outcome } from "./domain.js";
import { panelOutcome, type PanelService } from "./panel-service.js";

const job = new Attribute("fieldwork-request", jsonCodec<FieldworkRequest>({ decode: fieldworkRequest }));
const reference = new Attribute("panel-reference", jsonCodec<{ value: string }>());
type Progress = Outcome | { status: "running" };
const progress = new Attribute("fieldwork-progress", jsonCodec<{ runId: string; state: Progress }>());
type StopReason = "requested" | "deadline";
const stopRequests = new Channel("stop-requests", jsonCodec<{ reason: StopReason }>());
const providerLock = progress.lock();
const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

function providerOptions(): StepOptions {
  // Release the lock between methods so a queued stop can run during a provider outage.
  return {
    executeLockAttributes: [providerLock],
    executeMethodTimeoutMs: 25_000,
    heartbeatTimeoutMs: 25_000,
    executeRetry: { maximumAttempts: 1 },
  };
}

// dex:group group-id:launch group-label:"Launch fieldwork"
// dex:explanation text:"Schedule the provider start and the durable stop listener."
class LaunchFieldwork implements Step<FieldworkRequest> {
  readonly inputCodec = jsonCodec<FieldworkRequest>({ decode: fieldworkRequest });
  getStepType() { return "LaunchFieldwork"; }

  execute(_context: Context, _request: FieldworkRequest): StepDecision {
    return goToMany(StepMovement.of(BeginPanel, undefined), StepMovement.of(AwaitStop, undefined));
  }
}

// dex:group group-id:launch group-label:"Launch fieldwork"
// dex:explanation text:"Start panel fieldwork with a stable reference."
class BeginPanel implements Step<void> {
  constructor(private readonly panel: PanelService) {}
  getStepType() { return "BeginPanel"; }
  getStepOptions(): StepOptions { return { ...providerOptions(), executeFailure: ExecuteFailure.proceedTo(RetryPanelStart) }; }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const status = await this.panel.start(job.get(context)!, reference.get(context)!.value, context.cancellationSignal);
    const outcome = panelOutcome(status);
    if (outcome) {
      progress.set(context, { runId: context.runId, state: outcome });
      return forceComplete(outcome);
    }
    progress.set(context, { runId: context.runId, state: { status: "running" } });
    return goTo(PollPanel, undefined);
  }
}

// dex:group group-id:launch group-label:"Launch fieldwork"
// dex:explanation text:"Wait briefly before retrying an unconfirmed provider start."
class RetryPanelStart implements Step<void> {
  getStepType() { return "RetryPanelStart"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(2_000)); }
  execute(): StepDecision { return goTo(BeginPanel, undefined); }
}

// dex:group group-id:monitor group-label:"Monitor fieldwork"
// dex:explanation text:"Poll the provider on a durable timer and record its terminal result."
class PollPanel implements Step<void> {
  constructor(private readonly panel: PanelService, private readonly pollMs: number) {}
  getStepType() { return "PollPanel"; }
  getStepOptions(): StepOptions { return { ...providerOptions(), executeFailure: ExecuteFailure.proceedTo(RetryPanelPoll) }; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(this.pollMs, "panel-poll")); }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const status = await this.panel.status(job.get(context)!.fieldworkNumber, context.cancellationSignal);
    const outcome = panelOutcome(status);
    if (!outcome) return goTo(PollPanel, undefined);
    progress.set(context, { runId: context.runId, state: outcome });
    return forceComplete(outcome);
  }
}

// dex:group group-id:monitor group-label:"Monitor fieldwork"
// dex:explanation text:"Reschedule the provider status check after an unconfirmed read."
class RetryPanelPoll implements Step<void> {
  getStepType() { return "RetryPanelPoll"; }
  execute(): StepDecision { return goTo(PollPanel, undefined); }
}

// dex:group group-id:stop group-label:"Stop fieldwork"
// dex:explanation text:"Wait for a user, study, or deadline stop request."
class AwaitStop implements Step<void> {
  getStepType() { return "AwaitStop"; }
  waitFor(): Wait { return Wait.until(stopRequests.forOne()); }

  execute(context: Context): StepDecision {
    return goTo(StopPanel, stopRequests.results(context)[0]!);
  }
}

// dex:group group-id:stop group-label:"Stop fieldwork"
// dex:explanation text:"End payments and record the outcome returned by the provider."
class StopPanel implements Step<{ reason: StopReason }> {
  constructor(private readonly panel: PanelService) {}
  getStepType() { return "StopPanel"; }
  getStepOptions(): StepOptions { return { ...providerOptions(), executeFailure: ExecuteFailure.proceedTo(RetryPanelStop) }; }

  async execute(context: AsyncContext, { reason }: { reason: StopReason }): Promise<StepDecision> {
    const request = job.get(context)!;
    if (!progress.get(context)) {
      // Seal a possibly in-flight start before closing the run and permitting a new run.
      await this.panel.start(request, reference.get(context)!.value, context.cancellationSignal);
    }
    const stopped = await this.panel.stop(request.fieldworkNumber, context.cancellationSignal);
    const outcome = panelOutcome(stopped, reason);
    if (!outcome) throw new Error("Panel service still reports running after stop");
    progress.set(context, { runId: context.runId, state: outcome });
    return forceComplete(outcome);
  }
}

// dex:group group-id:stop group-label:"Stop fieldwork"
// dex:explanation text:"Wait briefly before retrying an unconfirmed provider stop."
class RetryPanelStop implements Step<{ reason: StopReason }> {
  getStepType() { return "RetryPanelStop"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(2_000)); }
  execute(_context: Context, input: { reason: StopReason }): StepDecision { return goTo(StopPanel, input); }
}

interface FieldworkSnapshot {
  request: FieldworkRequest;
  progress?: Progress;
}

export class FieldworkFlow implements Flow<FieldworkRequest> {
  private readonly launch = new LaunchFieldwork();
  private readonly begin: BeginPanel;
  private readonly retryStart = new RetryPanelStart();
  private readonly poll: PollPanel;
  private readonly retryPoll = new RetryPanelPoll();
  private readonly awaitStop = new AwaitStop();
  private readonly stop: StopPanel;
  private readonly retryStop = new RetryPanelStop();

  constructor(panel: PanelService, pollMs: number) {
    this.begin = new BeginPanel(panel);
    this.poll = new PollPanel(panel, pollMs);
    this.stop = new StopPanel(panel);
  }

  getFlowType() { return "Fieldwork"; }

  getSteps() {
    return StepList.startStep(this.launch).otherSteps(
      this.begin, this.retryStart, this.poll, this.retryPoll, this.awaitStop, this.stop, this.retryStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [job, reference, progress], channels: [stopRequests] };
  }

  readRun(context: Context): RPCResult<FieldworkSnapshot> {
    return {
      output: { request: job.get(context)!, progress: progress.get(context)?.state },
    };
  }

  requestStop(context: Context): void {
    stopRequests.publish(context, { reason: "requested" });
  }

  handleTimeout(context: AsyncContext): StepDecision {
    stopRequests.publish(context, { reason: "deadline" });
    return deadEnd();
  }
}

declareRPCMethod(FieldworkFlow, "readRun", {});
declareRPCMethod(FieldworkFlow, "requestStop", { isTransactional: true });

export type Admission =
  | { admitted: true; runId: string }
  | { admitted: false; reason: "different_request_running" };

export class FieldworkJobs {
  constructor(private readonly getClient: () => Client, readonly flow: FieldworkFlow) {}

  async start(request: FieldworkRequest, operationId: string): Promise<Admission> {
    const client = this.getClient();
    const id = fieldworkId(request.fieldworkNumber);
    const key = requestKey("fieldwork-start", operationId, request.fieldworkNumber, request.panelId, request.questionnaire);
    try {
      const runId = await client.startFlow(this.flow, id, request, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        requestId: key,
        ignoreAlreadyStarted: true,
        timeoutMs: thirtyDaysMs,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        attributes: [InitialAttribute.of(job, request), InitialAttribute.of(reference, { value: key })],
      });
      return { admitted: true, runId };
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }

    // Admission was blocked at start time. A run finishing during this read
    // still contributed its original decision and, if matched, its outcome.
    const existing = await client.describeFlow(id);
    const snapshot = await client.invokeRPC(this.flow.readRun, id, existing.runId);
    if (snapshot.request.panelId !== request.panelId || snapshot.request.questionnaire !== request.questionnaire) {
      return { admitted: false, reason: "different_request_running" };
    }
    return { admitted: true, runId: existing.runId };
  }

  async lookup(number: string) {
    const client = this.getClient();
    const id = fieldworkId(number);
    const info = await client.describeFlow(id);
    const snapshot = await client.invokeRPC(this.flow.readRun, id, info.runId);
    return {
      ...info,
      request: snapshot.request,
      progress: snapshot.progress ?? (info.status === "running" ? { status: "starting" } : unavailable),
    };
  }

  async outcome(number: string, runId: string): Promise<Outcome | undefined> {
    const client = this.getClient();
    const id = fieldworkId(number);
    try {
      const latest = await client.describeFlow(id);
      if (latest.runId === runId) {
        if (latest.status === "running") return undefined;
        const [committed] = await client.getAttributes(id, progress);
        if (committed?.runId === runId && committed.state.status !== "running") return committed.state;
      }
      // With ALLOW_IF_NOT_RUNNING, a newer run proves that this pinned run closed.
      const snapshot = await client.invokeRPC(this.flow.readRun, id, runId);
      return snapshot.progress && snapshot.progress.status !== "running" ? snapshot.progress : unavailable;
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return unavailable;
      throw error;
    }
  }

  async stop(number: string, runId: string): Promise<void> {
    const client = this.getClient();
    try {
      await client.invokeRPCWithOptions(
        this.flow.requestStop,
        fieldworkId(number),
        { requestId: "request-fieldwork-stop" },
        runId,
      );
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
    }
  }
}

const unavailable = { status: "failed", reason: "run_unavailable" } as const;

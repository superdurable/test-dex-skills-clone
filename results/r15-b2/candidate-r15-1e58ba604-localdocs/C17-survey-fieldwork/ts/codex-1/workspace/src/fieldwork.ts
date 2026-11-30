import {
  Attribute, Channel, ExecuteFailure, FlowTimeoutPolicy, IdReusePolicy, InitialAttribute,
  StepList, StepMovement, Timer, Wait, deadEnd, forceComplete, goTo, goToMany,
  booleanCodec, jsonCodec, rpc, stringCodec, voidCodec, withCancelingSteps,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, StartFlowOptions,
  Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { fieldworkCodec } from "./domain.js";
import type { FieldworkInput, Outcome, StopReason } from "./domain.js";
import type { PanelService, PanelStatus } from "./panel-service.js";

export const FIELDWORK_DEADLINE_MS = 30 * 24 * 60 * 60 * 1000;

type FieldworkProgress =
  | { status: "starting" | "running" }
  | { status: "stopping"; reason: StopReason }
  | Outcome;

export type FieldworkSnapshot = {
  runId: string;
  input: FieldworkInput;
  progress: FieldworkProgress;
  outcome?: Outcome;
};

const definition = new Attribute("fieldwork-definition", fieldworkCodec);
const providerStartConfirmed = new Attribute("provider-start-confirmed", booleanCodec);
const progress = new Attribute("fieldwork-progress", jsonCodec<FieldworkProgress>());
export const fieldworkOutcome = new Attribute("fieldwork-outcome", jsonCodec<Outcome>());
export const fieldworkOutcomeRunId = new Attribute("fieldwork-outcome-run", stringCodec);
const stopRequests = new Channel("fieldwork-stop-requests", jsonCodec<{ reason: StopReason }>());
const serviceOptions = { executeMethodTimeoutMs: 35_000, heartbeatTimeoutMs: 35_000 };

export function fieldworkStartOptions(input: FieldworkInput, requestId: string, retry = false): StartFlowOptions {
  return {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: retry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: FIELDWORK_DEADLINE_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    attributes: [InitialAttribute.of(definition, input)],
  };
}

function finish(context: Context, result: Outcome): void {
  progress.set(context, result);
  fieldworkOutcome.set(context, result);
  fieldworkOutcomeRunId.set(context, context.runId);
}

function terminalStatus(status: PanelStatus, reason: StopReason): Outcome {
  if (status.status === "stopped") return { status: "stopped", reason };
  if (status.status === "completed" || status.status === "failed") return status;
  throw new Error("Panel service still reports running fieldwork");
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Start the provider branch and arm the stop listener."
class BeginFieldwork implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "BeginFieldwork"; }

  execute(_context: Context, _input: void): StepDecision {
    return goToMany(StepMovement.of(StartWithPanel, undefined), StepMovement.of(AwaitFieldworkStop, undefined));
  }
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Start the panel with a stable reference for this run."
class StartWithPanel implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly panel: PanelService) {}

  getStepType() { return "StartWithPanel"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RequestFieldworkRecovery),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const input = definition.get(context)!;
    await this.panel.start(input, context.runId, context.cancellationSignal);
    providerStartConfirmed.set(context, true);
    progress.set(context, { status: "running" });
    return goTo(InspectFieldwork, undefined);
  }
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Poll the panel until it returns a terminal fieldwork result."
class InspectFieldwork implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly panel: PanelService, private readonly intervalMs: number) {}

  getStepType() { return "InspectFieldwork"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RequestFieldworkRecovery),
    };
  }

  waitFor(): Wait { return Wait.until(Timer.byDuration(this.intervalMs, "panel-status")); }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const { fieldworkNumber } = definition.get(context)!;
    const status = await this.panel.status(fieldworkNumber, context.cancellationSignal);
    if (status.status === "running") return goTo(InspectFieldwork, undefined);
    const result = terminalStatus(status, "manual");
    finish(context, result);
    return forceComplete(result);
  }
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Send exhausted provider errors through the same payment cleanup as a stop."
class RequestFieldworkRecovery implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "RequestFieldworkRecovery"; }

  execute(context: Context): StepDecision {
    stopRequests.publish(context, { reason: "service_error" });
    return deadEnd();
  }
}

// dex:group group-id:stop group-label:"Stop payments"
// dex:explanation text:"On a stop command or the deadline, cancel polling and hand off to cleanup."
class AwaitFieldworkStop implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "AwaitFieldworkStop"; }

  waitFor(): Wait { return Wait.until(stopRequests.forOne()); }

  execute(context: Context): StepDecision {
    const [{ reason }] = stopRequests.results(context);
    progress.set(context, { status: "stopping", reason });
    return withCancelingSteps(goTo(StopPanelFieldwork, undefined), StartWithPanel, InspectFieldwork, RequestFieldworkRecovery);
  }
}

// dex:group group-id:stop group-label:"Stop payments"
// dex:explanation text:"Stop payments and confirm the provider's terminal outcome before closing."
class StopPanelFieldwork implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly panel: PanelService) {}

  getStepType() { return "StopPanelFieldwork"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions,
      executeRetry: { maximumIntervalMs: 30_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryPanelStop),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const input = definition.get(context)!;
    const state = progress.get(context)!;
    if (state.status !== "stopping") throw new Error("Missing fieldwork stop reason");
    const signal = context.cancellationSignal;
    let status = await this.panel.stop(input.fieldworkNumber, signal);
    if (!providerStartConfirmed.get(context)) {
      // The early stop covers an in-flight start. Replay the stable reference
      // and stop again in case the first stop saw the previous retry's outcome.
      await this.panel.start(input, context.runId, signal);
      status = await this.panel.stop(input.fieldworkNumber, signal);
    }
    const result = terminalStatus(status, state.reason);
    finish(context, result);
    return forceComplete(result);
  }
}

// dex:group group-id:stop group-label:"Stop payments"
// dex:explanation text:"Keep payment cleanup scheduled after a prolonged panel service outage."
class RetryPanelStop implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "RetryPanelStop"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000, "retry-panel-stop")); }

  execute(): StepDecision { return goTo(StopPanelFieldwork, undefined); }
}

export class FieldworkFlow implements Flow<void> {
  private readonly begin = new BeginFieldwork();
  private readonly start: StartWithPanel;
  private readonly inspect: InspectFieldwork;
  private readonly recovery = new RequestFieldworkRecovery();
  private readonly awaitStop = new AwaitFieldworkStop();
  private readonly stop: StopPanelFieldwork;
  private readonly retryStop = new RetryPanelStop();

  constructor(panel: PanelService, intervalMs: number) {
    this.start = new StartWithPanel(panel);
    this.inspect = new InspectFieldwork(panel, intervalMs);
    this.stop = new StopPanelFieldwork(panel);
  }

  getFlowType() { return "FieldworkFlow"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.begin).otherSteps(
      this.start, this.inspect, this.recovery, this.awaitStop, this.stop, this.retryStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [definition, providerStartConfirmed, progress, fieldworkOutcome, fieldworkOutcomeRunId], channels: [stopRequests] };
  }

  @rpc({ isTransactional: true })
  requestStop(context: Context, input: { reason: "manual" | "quick" }): void {
    stopRequests.publish(context, input);
  }

  @rpc()
  readFieldwork(context: Context): RPCResult<FieldworkSnapshot> {
    return {
      output: {
        runId: context.runId,
        input: definition.get(context)!,
        progress: progress.get(context) ?? { status: "starting" },
        outcome: fieldworkOutcome.get(context),
      },
    };
  }

  handleTimeout(context: Context): StepDecision {
    stopRequests.publish(context, { reason: "timeout" });
    return deadEnd();
  }
}

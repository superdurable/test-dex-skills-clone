import {
  Attribute, Channel, deadEnd, declareRPCMethod, FlowTimeoutPolicy,
  forceComplete, goTo, IdReusePolicy, InitialAttribute, jsonCodec, StepList, Timer, Wait,
  type AsyncContext, type Context, type Flow, type PersistenceSchema,
  type StartFlowOptions, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { fieldworkRequestCodec, fingerprint, type FieldworkOutcome, type FieldworkRequest, type StopReason } from "./domain.js";
import type { PanelService } from "./panel-service.js";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
export const fieldworkRequest = new Attribute("request", fieldworkRequestCodec);
export const fieldworkOutcome = new Attribute("outcome", jsonCodec<FieldworkOutcome>());
const stopReasonCodec = jsonCodec<{ reason: StopReason }>();
export const fieldworkStopRequest = new Attribute("stop-request", stopReasonCodec);
const stopSignals = new Channel("stop-signals", stopReasonCodec);

const panelCallOptions: StepOptions = { executeMethodTimeoutMs: 25_000 };
const serviceRetryMs = 5_000;
type StartPanelInput = { reference: string; retry?: boolean };
type StopPanelInput = { reason: StopReason; retry?: boolean };

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Start respondent fieldwork using an idempotent reference for this logical start."
class StartPanel implements Step<StartPanelInput> {
  constructor(private readonly panelService: PanelService) {}

  getStepType() { return "StartPanel"; }
  getStepOptions(): StepOptions { return panelCallOptions; }

  waitFor(_context: Context, input: StartPanelInput): Wait {
    return Wait.until(Timer.byDuration(input.retry ? serviceRetryMs : 0, "start-panel"));
  }

  async execute(context: AsyncContext, input: StartPanelInput): Promise<StepDecision> {
    const request = fieldworkRequest.get(context)!;
    let status;
    try {
      status = await this.panelService.start(request, input.reference, context.cancellationSignal);
    } catch (error) {
      context.cancellationSignal.throwIfAborted();
      console.warn("Panel start will be retried", error);
      return goTo(StartPanel, { ...input, retry: true });
    }
    if (status.status === "running") return goTo(CheckPanel, undefined);
    fieldworkOutcome.set(context, status);
    return forceComplete(status);
  }
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Wait for a stop request or poll the respondent panel for its final result."
class CheckPanel implements Step<void> {
  constructor(private readonly panelService: PanelService, private readonly pollMs: number) {}

  getStepType() { return "CheckPanel"; }
  getStepOptions(): StepOptions { return panelCallOptions; }

  waitFor(): Wait {
    return Wait.anyOf(stopSignals.forOne(), Timer.byDuration(this.pollMs, "poll-panel"));
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const [stop] = stopSignals.results(context);
    if (stop) return goTo(StopPanel, stop);

    const { fieldworkNumber } = fieldworkRequest.get(context)!;
    let status;
    try {
      status = await this.panelService.status(fieldworkNumber, context.cancellationSignal);
    } catch (error) {
      context.cancellationSignal.throwIfAborted();
      console.warn("Panel status read will be retried", error);
      return goTo(CheckPanel, undefined);
    }
    if (status.status === "running") return goTo(CheckPanel, undefined);
    fieldworkOutcome.set(context, status);
    return forceComplete(status);
  }
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Stop respondent payments and record the panel service's confirmed terminal result."
class StopPanel implements Step<StopPanelInput> {
  constructor(private readonly panelService: PanelService) {}

  getStepType() { return "StopPanel"; }
  getStepOptions(): StepOptions { return panelCallOptions; }

  waitFor(_context: Context, input: StopPanelInput): Wait {
    return Wait.until(Timer.byDuration(input.retry ? serviceRetryMs : 0, "stop-panel"));
  }

  async execute(context: AsyncContext, input: StopPanelInput): Promise<StepDecision> {
    const { fieldworkNumber } = fieldworkRequest.get(context)!;
    let status;
    try {
      status = await this.panelService.stop(fieldworkNumber, context.cancellationSignal);
    } catch (error) {
      context.cancellationSignal.throwIfAborted();
      console.warn("Panel stop will be retried", error);
      return goTo(StopPanel, { ...input, retry: true });
    }
    if (status.status === "running") return goTo(StopPanel, { ...input, retry: true });
    const outcome = status.status === "stopped" ? { ...status, reason: input.reason } : status;
    fieldworkOutcome.set(context, outcome);
    return forceComplete(outcome);
  }
}

export class FieldworkFlow implements Flow<StartPanelInput> {
  private readonly startPanel: StartPanel;
  private readonly checkPanel: CheckPanel;
  private readonly stopPanel: StopPanel;

  constructor(service: PanelService, pollMs: number) {
    this.startPanel = new StartPanel(service);
    this.checkPanel = new CheckPanel(service, pollMs);
    this.stopPanel = new StopPanel(service);
  }

  getFlowType() { return "Fieldwork"; }
  getSteps() { return StepList.startStep(this.startPanel).otherSteps(this.checkPanel, this.stopPanel); }
  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkRequest, fieldworkOutcome, fieldworkStopRequest], channels: [stopSignals] };
  }

  requestStop(context: Context, input: { reason: "manual" | "quick-study" }): void {
    if (fieldworkStopRequest.get(context)) return;
    fieldworkStopRequest.set(context, input);
    stopSignals.publish(context, input);
  }

  handleTimeout(context: AsyncContext): StepDecision {
    stopSignals.publish(context, { reason: "deadline" });
    return deadEnd();
  }
}

declareRPCMethod(FieldworkFlow, "requestStop", {
  inputCodec: jsonCodec<{ reason: "manual" | "quick-study" }>(),
  lockAttributes: [fieldworkStopRequest.lock()],
});

export function fieldworkStart(request: FieldworkRequest, operation: string): {
  input: { reference: string };
  options: StartFlowOptions;
} {
  const reference = fingerprint("panel-fieldwork", operation, request);
  return {
    input: { reference },
    options: {
      requestId: reference,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      timeoutMs: THIRTY_DAYS_MS,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      attributes: [InitialAttribute.of(fieldworkRequest, request)],
    },
  };
}

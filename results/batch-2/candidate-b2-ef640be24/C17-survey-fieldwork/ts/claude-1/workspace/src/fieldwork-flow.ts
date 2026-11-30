import {
  Attribute,
  Client,
  ExecuteFailure,
  FlowTimeoutPolicy,
  IdReusePolicy,
  StepList,
  StepRef,
  forceComplete,
  goTo,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  int64Codec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { PanelService } from "./services.js";

/** Every fieldwork ends on its own after this long, even if nobody stops it. */
export const FIELDWORK_MAX_DURATION_MS = 30 * 24 * 60 * 60_000;

export interface FieldworkInput {
  readonly panelId: string;
  /** Flow ID of the study to tell when this fieldwork ends. Absent for fieldwork started directly. */
  readonly studyFlowId?: string;
}

/** How a fieldwork ended. `responseCount` for completed, `failure` for failed. */
export interface FieldworkOutcome {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly responseCount?: number;
  readonly failure?: string;
}

export const fieldworkInputCodec = jsonCodec<FieldworkInput>({
  typeName: "FieldworkInput",
  decode: (value) => {
    const v = value as Partial<FieldworkInput>;
    if (typeof v.panelId !== "string" || v.panelId === "") throw new TypeError("invalid FieldworkInput");
    return { panelId: v.panelId, studyFlowId: typeof v.studyFlowId === "string" ? v.studyFlowId : undefined };
  },
});

export const fieldworkOutcomeCodec = jsonCodec<FieldworkOutcome>({
  typeName: "FieldworkOutcome",
  decode: (value) => {
    const v = value as Partial<FieldworkOutcome>;
    if (typeof v.fieldworkNumber !== "string" || typeof v.panelId !== "string" ||
        (v.status !== "completed" && v.status !== "failed" && v.status !== "stopped")) {
      throw new TypeError("invalid FieldworkOutcome");
    }
    return v as FieldworkOutcome;
  },
});

/** Tells a study that one of its fieldworks ended. Idempotent on the receiving side. */
export type StudyNotifier = (studyFlowId: string, outcome: FieldworkOutcome) => Promise<void>;

const fieldworkStatus = new Attribute("fieldwork-status", stringCodec);
const fieldworkPanel = new Attribute("fieldwork-panel", stringCodec);
const fieldworkStudy = new Attribute("fieldwork-study", stringCodec);
const fieldworkResponseCount = new Attribute("fieldwork-response-count", int64Codec);
const fieldworkFailure = new Attribute("fieldwork-failure", stringCodec);

function record(context: Context, outcome: FieldworkOutcome): void {
  fieldworkStatus.set(context, outcome.status);
  if (outcome.responseCount !== undefined) fieldworkResponseCount.set(context, BigInt(outcome.responseCount));
  if (outcome.failure !== undefined) fieldworkFailure.set(context, outcome.failure);
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Commit the panel, study link and running status so they are readable during fieldwork."
class OpenFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public getStepType(): string {
    return "OpenFieldwork";
  }

  public execute(context: Context, input: FieldworkInput): StepDecision {
    fieldworkPanel.set(context, input.panelId);
    if (input.studyFlowId !== undefined) fieldworkStudy.set(context, input.studyFlowId);
    fieldworkStatus.set(context, "running");
    return goTo(new StepRef("RunFieldwork"), input);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Run the survey on the panel and record its response count."
class RunFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public constructor(private readonly panels: PanelService) {}

  public getStepType(): string {
    return "RunFieldwork";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: FIELDWORK_MAX_DURATION_MS,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordFieldworkFailure")),
    };
  }

  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    const responseCount = await this.panels.collectResponseCount(input.panelId, context.flowId, context.cancellationSignal);
    const outcome: FieldworkOutcome = { fieldworkNumber: context.flowId, panelId: input.panelId, status: "completed", responseCount };
    record(context, outcome);
    return goTo(new StepRef("NotifyStudy"), { outcome, studyFlowId: input.studyFlowId });
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Record that the fieldwork failed after its retries."
class RecordFieldworkFailure implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public getStepType(): string {
    return "RecordFieldworkFailure";
  }

  public execute(context: Context, input: FieldworkInput): StepDecision {
    const outcome: FieldworkOutcome = {
      fieldworkNumber: context.flowId,
      panelId: input.panelId,
      status: "failed",
      failure: context.recoveryError?.detail ?? "fieldwork failed",
    };
    record(context, outcome);
    return goTo(new StepRef("NotifyStudy"), { outcome, studyFlowId: input.studyFlowId });
  }
}

interface NotifyInput {
  readonly outcome: FieldworkOutcome;
  readonly studyFlowId?: string;
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Tell the owning study, if any, that this fieldwork ended."
class NotifyStudy implements Step<NotifyInput> {
  public readonly inputCodec = jsonCodec<NotifyInput>();

  public constructor(private readonly notifyStudy: StudyNotifier) {}

  public getStepType(): string {
    return "NotifyStudy";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(_context: AsyncContext, input: NotifyInput): Promise<StepDecision> {
    if (input.studyFlowId !== undefined) {
      await this.notifyStudy(input.studyFlowId, input.outcome);
    }
    return gracefulComplete(input.outcome);
  }
}

/** One fieldwork on one panel. Its Flow ID is the fieldwork number. */
export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly openFieldwork = new OpenFieldwork();
  private readonly runFieldwork: RunFieldwork;
  private readonly recordFieldworkFailure = new RecordFieldworkFailure();
  private readonly notifyStudyStep: NotifyStudy;

  public constructor(panels: PanelService, private readonly notifyStudy: StudyNotifier) {
    this.runFieldwork = new RunFieldwork(panels);
    this.notifyStudyStep = new NotifyStudy(notifyStudy);
  }

  public getFlowType(): string {
    return "FieldworkFlow";
  }

  public getSteps(): StepList<FieldworkInput> {
    return StepList.startStep(this.openFieldwork).otherSteps(this.runFieldwork, this.recordFieldworkFailure, this.notifyStudyStep);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkStatus, fieldworkPanel, fieldworkStudy, fieldworkResponseCount, fieldworkFailure] };
  }

  /** The 30-day limit: the Flow timeout fires this handler, which records a failure and ends the run. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const outcome: FieldworkOutcome = {
      fieldworkNumber: context.flowId,
      panelId: fieldworkPanel.get(context) ?? "",
      status: "failed",
      failure: "fieldwork exceeded 30 days",
    };
    record(context, outcome);
    const studyFlowId = fieldworkStudy.get(context);
    if (studyFlowId !== undefined) await this.notifyStudy(studyFlowId, outcome);
    return forceComplete(outcome); // cancels the still-running RunFieldwork
  }
}

export const fieldworkReads = { fieldworkStatus, fieldworkPanel, fieldworkStudy, fieldworkResponseCount, fieldworkFailure };

/**
 * Starts a fieldwork with the 30-day limit. Study code and every team that starts fieldwork
 * directly must use this, so the limit is always set.
 */
export async function startFieldwork(
  client: Client,
  flow: FieldworkFlow,
  fieldworkNumber: string,
  input: FieldworkInput,
  idReusePolicy: IdReusePolicy = IdReusePolicy.DISALLOW,
  requestId: string = `start-${fieldworkNumber}`,
): Promise<void> {
  await client.startFlow(flow, fieldworkNumber, input, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy,
    timeoutMs: FIELDWORK_MAX_DURATION_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { methodTimeoutMs: 120_000, retry: { maximumAttempts: 5 } },
  });
}

/**
 * FieldworkFlow: fieldwork on one panel, a top-level Flow whose Flow ID is its fieldwork number.
 * The fieldwork team looks it up, retries it, and stops it by that number.
 */

import {
  Attribute,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IndexType,
  StepList,
  StepMovement,
  forceFail,
  goTo,
  gracefulComplete,
  int64Codec,
  rpc,
  stringCodec,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakePanelService } from "./panel-service.js";
import type {
  FieldworkReport,
  FieldworkRequest,
  FieldworkResult,
  PendingFieldworkReport,
  StopFieldworkRequest,
} from "./survey-models.js";
import type { SurveyStudyFlow } from "./survey-study-flow.js";

/** Search index keys of the two indexed fieldwork Attributes. */
export const RESPONSE_COUNT_INDEX_KEY = "int1";
export const ASSIGNMENT_KEY_INDEX_KEY = "keyword1";
export const STOP_SOURCE_INDEX_KEY = "keyword2";

/**
 * The committed response count of a completed fieldwork. It is indexed, so a study reads the
 * count of the exact run it claimed through search.
 */
// dex:indexed-attribute attribute-key:fieldworkResponseCount index-key:int1 index-type:int value-type:int64 description:"Response count of a completed fieldwork run"
export const fieldworkResponseCount = new Attribute("fieldworkResponseCount", int64Codec, {
  type: IndexType.INT,
  indexKey: RESPONSE_COUNT_INDEX_KEY,
});
/**
 * The fieldwork's business identity, written with its start. It is indexed, so a study checks
 * the exact run before it claims a run that another start created.
 */
// dex:indexed-attribute attribute-key:fieldworkAssignmentKey index-key:keyword1 index-type:keyword value-type:string description:"Business identity of the fieldwork request"
export const fieldworkAssignmentKey = new Attribute("fieldworkAssignmentKey", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: ASSIGNMENT_KEY_INDEX_KEY,
});
/**
 * The stop Request ID of the study that stopped this run. It is indexed, so a retried close still
 * finds the runs it stopped by run ID.
 */
// dex:indexed-attribute attribute-key:fieldworkStopSource index-key:keyword2 index-type:keyword value-type:string description:"Stop Request ID of the study that stopped this run"
export const fieldworkStopSource = new Attribute("fieldworkStopSource", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: STOP_SOURCE_INDEX_KEY,
});

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service for the panel's response count and commit it."
class RunFieldwork implements Step<FieldworkRequest> {
  public constructor(private readonly panels: FakePanelService) {}

  public getStepType(): string {
    return "RunFieldwork";
  }

  public getStepOptions(): StepOptions {
    // After the last attempt the fieldwork Flow fails. SYNC stores the count before the report.
    return {
      executeRetry: { initialIntervalMs: 60_000, maximumAttempts: 5 },
      executeDurability: "sync",
    };
  }

  public async execute(context: Context, request: FieldworkRequest): Promise<StepDecision> {
    const responseCount = await this.panels.collectResponseCount(request);
    fieldworkResponseCount.set(context, BigInt(responseCount));
    const result: FieldworkResult = {
      fieldworkNumber: request.fieldworkNumber,
      panelId: request.panelId,
      responseCount,
    };
    const pending: PendingFieldworkReport = { result, studyFlowId: request.studyFlowId };
    return goTo(ReportFieldworkResult, pending);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Report the response count to the study that started this fieldwork, then end with it."
class ReportFieldworkResult implements Step<PendingFieldworkReport> {
  public constructor(
    private readonly getClient: () => Client,
    private readonly getStudyFlow: () => SurveyStudyFlow,
  ) {}

  public getStepType(): string {
    return "ReportFieldworkResult";
  }

  /** Keeps the report SYNC, like the Step that stores the count. */
  public getStepOptions(): StepOptions {
    return { executeDurability: "sync" };
  }

  public async execute(context: Context, pending: PendingFieldworkReport): Promise<StepDecision> {
    if (pending.studyFlowId === undefined || pending.studyFlowId === "") {
      return gracefulComplete(pending.result);
    }
    // Calling a field through this would hide the Step class from the Flow visualizer.
    const getClient = this.getClient;
    const getStudyFlow = this.getStudyFlow;
    // This run has not completed yet, so the study treats the report as a cache and a wake-up.
    const report: FieldworkReport = {
      fieldworkNumber: pending.result.fieldworkNumber,
      runId: context.runId,
      responseCount: pending.result.responseCount,
    };
    // Stable per fieldwork run, so a retried report changes the study once.
    const requestId = `report:${context.flowId}:${context.runId}`;
    try {
      await getClient().invokeRPCWithOptions(getStudyFlow().recordFieldworkResult, pending.studyFlowId, report, {
        requestId,
      });
    } catch (error) {
      // A closed or closing study ends the attempts; the count stays readable through the Client.
      if (
        !(error instanceof FlowNotFoundError) &&
        !(error instanceof FlowNotActiveOrNotFoundError) &&
        !(error instanceof FlowClosingError)
      ) {
        throw error;
      }
    }
    return gracefulComplete(pending.result);
  }
}

// dex:group group-id:stop group-label:"Stopped by the study"
// dex:explanation text:"End this fieldwork run because the study that started it closed and stopped it."
class EndStoppedFieldwork implements Step<string> {
  public getStepType(): string {
    return "EndStoppedFieldwork";
  }

  public execute(_context: Context, reason: string): StepDecision {
    return forceFail(`stopped: ${reason}`);
  }
}

export class FieldworkFlow implements Flow<FieldworkRequest> {
  private readonly runFieldwork: RunFieldwork;
  private readonly reportFieldworkResult: ReportFieldworkResult;

  /**
   * @param getClient - Returns the Client that reports to the study; it is called only during execute.
   * @param getStudyFlow - Returns the study Flow whose RPC receives the report.
   */
  public constructor(panels: FakePanelService, getClient: () => Client, getStudyFlow: () => SurveyStudyFlow) {
    this.runFieldwork = new RunFieldwork(panels);
    this.reportFieldworkResult = new ReportFieldworkResult(getClient, getStudyFlow);
  }

  public getFlowType(): string {
    return "FieldworkFlow";
  }

  public getSteps(): StepList<FieldworkRequest> {
    return StepList.startStep(this.runFieldwork).otherSteps(this.reportFieldworkResult, new EndStoppedFieldwork());
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkResponseCount, fieldworkAssignmentKey, fieldworkStopSource] };
  }

  /**
   * Ends this run through its own Steps when request.runId names it. Returns true when it
   * stopped this run, and false for a request meant for another run of the same fieldwork
   * number, which it leaves untouched.
   */
  @rpc()
  public stopFieldworkRun(context: Context, request: StopFieldworkRequest): RPCResult<boolean> {
    if (context.runId !== request.runId) {
      return { output: false };
    }
    // Committed with the stop, so the study can tell this stop from an independent failure.
    fieldworkStopSource.set(context, request.stopSource);
    return {
      output: true,
      nextSteps: [StepMovement.of(EndStoppedFieldwork, request.reason)],
      cancelingSteps: [RunFieldwork, ReportFieldworkResult],
    };
  }
}

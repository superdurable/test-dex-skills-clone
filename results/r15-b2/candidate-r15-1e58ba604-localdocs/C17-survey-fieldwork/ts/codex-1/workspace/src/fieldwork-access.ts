import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { fieldworkFlowId } from "./domain.js";
import type { FieldworkInput, Outcome } from "./domain.js";
import { fieldworkOutcome, fieldworkOutcomeRunId, fieldworkStartOptions } from "./fieldwork.js";
import type { FieldworkFlow } from "./fieldwork.js";

export class FieldworkAccess {
  constructor(
    private readonly client: () => Client,
    private readonly flow: FieldworkFlow,
  ) {}

  start(input: FieldworkInput, requestId: string, retry = false): Promise<string> {
    return this.client().startFlow(
      this.flow, fieldworkFlowId(input.fieldworkNumber), undefined, fieldworkStartOptions(input, requestId, retry),
    );
  }

  async startForStudy(input: FieldworkInput & { studyRunId: string }): Promise<string> {
    try {
      return await this.start(input, `study:${input.studyRunId}:${input.fieldworkNumber}`);
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // An operator can retry the fieldwork before this study Step's result commits.
      // Retries preserve the original run ID and original study identity.
      const existing = await this.readLatest(input.fieldworkNumber);
      if (existing.input.studyRunId !== input.studyRunId ||
          existing.input.panelId !== input.panelId ||
          existing.input.questionnaire !== input.questionnaire) {
        throw new Error(`Fieldwork number has a different owner: ${input.fieldworkNumber}`, { cause: error });
      }
      return existing.input.originalRunId ?? existing.runId;
    }
  }

  async readLatest(fieldworkNumber: string) {
    const info = await this.client().describeFlow(fieldworkFlowId(fieldworkNumber));
    const snapshot = await this.readRun(fieldworkNumber, info.runId);
    return { ...snapshot, dexStatus: info.status };
  }

  async terminalOutcome(fieldworkNumber: string, runId: string): Promise<Outcome | undefined> {
    try {
      const flowId = fieldworkFlowId(fieldworkNumber);
      const info = await this.client().describeFlow(flowId);
      if (info.runId === runId && info.status === "running") return undefined;
      if (info.runId === runId) {
        const [outcome, outcomeRunId] = await this.client().getAttributes(flowId, fieldworkOutcome, fieldworkOutcomeRunId);
        if (outcomeRunId === runId) return outcome ?? { status: "failed" };
      }
      // A newer run implies the claimed run closed. The released SDK only
      // describes the latest run, so use a run-targeted RPC for the old outcome.
      const snapshot = await this.readRun(fieldworkNumber, runId);
      return snapshot.outcome ?? { status: "failed" };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return { status: "failed" };
      }
      throw error;
    }
  }

  async requestStop(fieldworkNumber: string, runId: string, reason: "manual" | "quick"): Promise<boolean> {
    try {
      await this.client().invokeRPCWithOptions(
        this.flow.requestStop,
        fieldworkFlowId(fieldworkNumber),
        { reason },
        { requestId: `stop:${reason}` },
        runId,
      );
      return true;
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError ||
          error instanceof FlowNotFoundError) return false;
      throw error;
    }
  }

  private readRun(fieldworkNumber: string, runId: string) {
    return this.client().invokeRPC(this.flow.readFieldwork, fieldworkFlowId(fieldworkNumber), runId);
  }
}

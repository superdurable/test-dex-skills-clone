import { randomUUID } from "node:crypto";
import {
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  jsonCodec,
  LongPollTimeoutError,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import {
  gradingOutcome,
  type GradingResult,
  type Sheet,
} from "./grading-flow.js";
import {
  MAX_WAITING_SHEETS,
  type MarkingSessionFlow,
  type SessionCounts,
  type SessionSummary,
} from "./marking-session-flow.js";

export type StartSessionResult =
  | { readonly status: "started" }
  | { readonly status: "session-number-in-use" }
  | { readonly status: "invalid-first-batch"; readonly detail: string };

export type SubmitSheetResult =
  | { readonly status: "accepted" }
  | { readonly status: "full-send-again-later" }
  | { readonly status: "busy-send-again-later" }
  | { readonly status: "session-ended" }
  | { readonly status: "unknown-session" }
  | { readonly status: "invalid-sheet" };

export interface SessionView {
  readonly state: "open" | "ended";
  readonly counts: SessionCounts;
}

export function sessionFlowId(sessionNumber: string): string {
  return `marking-session-${sessionNumber}`;
}

/** The only entry point for user actions. Holds no state of its own. */
export class MarkingController {
  public constructor(
    private readonly client: Client,
    private readonly sessionFlow: MarkingSessionFlow,
  ) {}

  /** Starts a session with the first batch from the scanning stations. */
  public async startSession(sessionNumber: string, firstBatch: readonly Sheet[]): Promise<StartSessionResult> {
    if (firstBatch.length === 0) {
      return { status: "invalid-first-batch", detail: "a session starts with at least one sheet" };
    }
    if (firstBatch.length > MAX_WAITING_SHEETS) {
      return { status: "invalid-first-batch", detail: `at most ${MAX_WAITING_SHEETS} sheets can wait` };
    }
    try {
      await this.client.startFlow(this.sessionFlow, sessionFlowId(sessionNumber), { sheets: firstBatch }, {
        requestId: `start-${sessionFlowId(sessionNumber)}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { status: "started" };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { status: "session-number-in-use" };
      }
      throw error;
    }
  }

  /** A scanning station sends one sheet to a session. */
  public async submitSheet(sessionNumber: string, sheet: Sheet): Promise<SubmitSheetResult> {
    const flowId = sessionFlowId(sessionNumber);
    // One request ID per call, reused only by the retries of this call.
    const requestId = `submit-${randomUUID()}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await this.client.invokeRPCWithOptions(this.sessionFlow.submitSheet, flowId, sheet, { requestId });
        if (outcome.accepted) {
          return { status: "accepted" };
        }
        return { status: outcome.reason === "full" ? "full-send-again-later" : "invalid-sheet" };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          if (attempt >= 12) {
            return { status: "busy-send-again-later" };
          }
          // Admissions to one session are serialized; back off with jitter.
          const backoffMs = Math.min(25 * 2 ** attempt, 400) * (0.5 + Math.random());
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          return this.refusalFor(flowId);
        }
        throw error;
      }
    }
  }

  /** Marking leads: graded, being graded, and waiting sheets of a session. */
  public async getSessionView(sessionNumber: string): Promise<SessionView | undefined> {
    const flowId = sessionFlowId(sessionNumber);
    try {
      const info = await this.client.describeFlow(flowId);
      const counts = await this.client.invokeRPC(this.sessionFlow.getSessionCounts, flowId);
      return { state: info.status === "running" ? "open" : "ended", counts };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Markers look a sheet up by its grading number. */
  public async getGrading(gradingNumber: string): Promise<GradingResult | undefined> {
    try {
      const [outcome] = await this.client.getAttributes(gradingNumber, gradingOutcome);
      return outcome;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Waits for the session to end by itself. Returns undefined if it is still open at the deadline. */
  public async waitForSessionEnd(sessionNumber: string, timeoutMs: number): Promise<SessionSummary | undefined> {
    try {
      const result = await this.client.waitForFlow(sessionFlowId(sessionNumber), timeoutMs);
      return result.status === "completed" ? result.singleOutput(summaryCodec) : undefined;
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) {
        return undefined;
      }
      throw error;
    }
  }

  private async refusalFor(flowId: string): Promise<SubmitSheetResult> {
    try {
      await this.client.describeFlow(flowId);
      return { status: "session-ended" };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return { status: "unknown-session" };
      }
      throw error;
    }
  }
}

const summaryCodec = jsonCodec<SessionSummary>({ typeName: "SessionSummary" });

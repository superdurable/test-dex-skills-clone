import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
  InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import type { DexApplication } from "./application.js";
import { gradingRecord, newGradingRecord } from "./grading-flow.js";
import { sessionStartOptions } from "./session-flow.js";
import { MAX_WAITING_SHEETS, type GradingRecord, type SessionCounts } from "./types.js";

export type StartSessionResult = "started" | "session-number-already-used" | "invalid-first-batch";
export type SubmitSheetResult = "accepted" | "session-full-send-again-later" | "busy-send-again-later" | "session-ended";
export type RegradeResult = "regrade-started" | "grading-in-progress" | "unknown-grading-number";

const sessionFlowId = (sessionNumber: string) => `session-${sessionNumber}`;
const isClosedFlow = (e: unknown) =>
  e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError || e instanceof FlowNotFoundError;

/** Minimal controller: every user action and read of the marking application. */
export class MarkingController {
  public constructor(private readonly app: DexApplication) {}

  /** Opens a session with the first batch of sheets from the scanning stations. */
  public async startSession(sessionNumber: string, firstBatchSheetIds: readonly string[]): Promise<StartSessionResult> {
    if (firstBatchSheetIds.length < 1 || firstBatchSheetIds.length > MAX_WAITING_SHEETS) return "invalid-first-batch";
    const start = { sheetIds: firstBatchSheetIds };
    try {
      await this.app.client.startFlow(this.app.sessionFlow, sessionFlowId(sessionNumber), start, {
        ...sessionStartOptions(start),
        // A retry of the same first batch attaches to the session; another batch under the same number conflicts.
        requestId: `start-${sessionFlowId(sessionNumber)}-${createHash("sha256").update(JSON.stringify(firstBatchSheetIds)).digest("hex").slice(0, 16)}`,
        ignoreAlreadyStarted: true,
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "session-number-already-used";
      throw error;
    }
  }

  /** A scanning station sends one sheet to a session by its number. */
  public submitSheet(sessionNumber: string, sheetId: string): Promise<SubmitSheetResult> {
    // One submit at a time per session in this process, so stations here never collide on the counter lock.
    const turn = (this.submitQueues.get(sessionNumber) ?? Promise.resolve()).then(() => this.submitSheetNow(sessionNumber, sheetId));
    const tail = turn.then(() => undefined, () => undefined);
    this.submitQueues.set(sessionNumber, tail);
    void tail.then(() => {
      if (this.submitQueues.get(sessionNumber) === tail) this.submitQueues.delete(sessionNumber);
    });
    return turn;
  }
  private readonly submitQueues = new Map<string, Promise<void>>();

  private async submitSheetNow(sessionNumber: string, sheetId: string): Promise<SubmitSheetResult> {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const outcome = await this.app.client.invokeRPC(this.app.sessionFlow.submitSheet, sessionFlowId(sessionNumber), sheetId);
        if (outcome === "ended") return "session-ended";
        return outcome === "accepted" ? "accepted" : "session-full-send-again-later";
      } catch (error: unknown) {
        if (isClosedFlow(error)) return "session-ended";
        if (!(error instanceof RpcLockConflictError)) throw error;
        await sleep(10 + Math.random() * 40 * Math.min(2 ** attempt, 8)); // another process holds the counter lock; jittered retry
      }
    }
    return "busy-send-again-later";
  }

  /** Graded, being graded, and waiting counts for marking leads. Works for ended sessions too. */
  public async getSessionCounts(sessionNumber: string): Promise<(SessionCounts & { sessionNumber: string }) | undefined> {
    try {
      const counts = await this.app.client.invokeRPC(this.app.sessionFlow.getSessionCounts, sessionFlowId(sessionNumber));
      const info = await this.app.client.describeFlow(sessionFlowId(sessionNumber));
      return { ...counts, sessionNumber, open: info.status === "running" };
    } catch (error: unknown) {
      if (isClosedFlow(error)) return undefined;
      throw error;
    }
  }

  /** Looks a grading up by its grading number. */
  public async getGrading(gradingNumber: string): Promise<GradingRecord | undefined> {
    try {
      const [grading] = await this.app.client.getAttributes(gradingNumber, gradingRecord);
      return grading;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Regrades a finished sheet under the same grading number as a new run of the same Flow.
   * The session does not count a regrade again. `regradeRequestId` makes a retried call safe.
   */
  public async regradeSheet(gradingNumber: string, regradeRequestId: string): Promise<RegradeResult> {
    const previous = await this.getGrading(gradingNumber);
    if (!previous) return "unknown-grading-number";
    const request = { gradingNumber, sessionFlowId: previous.sessionFlowId, sheetId: previous.sheetId, reportToSession: false };
    try {
      await this.app.client.startFlow(this.app.gradingFlow, gradingNumber, request, {
        requestId: `regrade-${gradingNumber}-${regradeRequestId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        attributes: [InitialAttribute.of(gradingRecord, newGradingRecord(request, "grading"))],
      });
      return "regrade-started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "grading-in-progress";
      throw error;
    }
  }
}

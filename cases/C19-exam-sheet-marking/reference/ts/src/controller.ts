/** A minimal controller: open a marking session, send sheets from stations, read the counts. */

import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  Registry,
  RpcLockConflictError,
  openBlobCache,
} from "@superdurable/dex";

import { GradeSheetFlow } from "./grade-sheet-flow.js";
import {
  MAX_WAITING_SHEETS,
  MarkingSessionFlow,
  sheetsGraded,
  sheetsGradingFailed,
  sheetsInGrading,
  type SessionCounts,
} from "./marking-session-flow.js";
import { FakeScoringService, type ExamSheet } from "./scoring-service.js";

/** What a scanning station is told about a sheet it sent. */
export type SheetDelivery = "accepted" | "sendAgainLater" | "sessionEnded";

export class MarkingSessionController {
  public constructor(
    private readonly client: Client,
    private readonly flow: MarkingSessionFlow,
  ) {}

  /** Opens one session per session number with its first batch; a repeat opens nothing new. */
  public async openSession(sessionNumber: string, firstBatch: readonly ExamSheet[]): Promise<string> {
    if (firstBatch.length === 0 || firstBatch.length > MAX_WAITING_SHEETS) {
      throw new Error(`a first batch has 1 to ${MAX_WAITING_SHEETS} sheets`);
    }
    const flowId = markingSessionFlowId(sessionNumber);
    try {
      // The default ID reuse policy never starts a second run for an ended session.
      await this.client.startFlow(this.flow, flowId, { sessionNumber, firstBatch });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    return flowId;
  }

  /** Sends one sheet from a station and tells the station what happened to it. */
  public async sendSheet(sessionNumber: string, sheet: ExamSheet): Promise<SheetDelivery> {
    try {
      const accepted = await this.client.invokeRPC(
        this.flow.sendSheet,
        markingSessionFlowId(sessionNumber),
        sheet,
      );
      return accepted ? "accepted" : "sendAgainLater";
    } catch (error) {
      if (isSessionEnded(error)) return "sessionEnded";
      // Another send held the session's lock; nothing was queued, so the station sends again.
      if (error instanceof RpcLockConflictError) return "sendAgainLater";
      throw error;
    }
  }

  /** Reads graded, being graded, and waiting counts; an ended session has nothing waiting. */
  public async readCounts(sessionNumber: string): Promise<SessionCounts> {
    const flowId = markingSessionFlowId(sessionNumber);
    try {
      return await this.client.invokeRPC(this.flow.describeSession, flowId);
    } catch (error) {
      if (!isSessionEnded(error)) throw error;
    }
    const [graded, gradingFailed, inGrading] = await this.client.getAttributes(
      flowId,
      sheetsGraded,
      sheetsGradingFailed,
      sheetsInGrading,
    );
    return { graded: graded ?? 0, gradingFailed: gradingFailed ?? 0, inGrading: inGrading ?? 0, waiting: 0 };
  }
}

function isSessionEnded(error: unknown): boolean {
  return (
    error instanceof FlowNotActiveOrNotFoundError ||
    error instanceof FlowNotFoundError ||
    error instanceof FlowClosingError
  );
}

export function markingSessionFlowId(sessionNumber: string): string {
  return `marking-session-${sessionNumber}`;
}

export function newMarkingSessionController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): MarkingSessionController {
  const gradeSheetFlow = new GradeSheetFlow(new FakeScoringService());
  const flow = new MarkingSessionFlow(gradeSheetFlow);
  const cache = openBlobCache({ directory: ".dex-blob-cache/marking-sessions", maxBytes: 1 << 28 });
  const client = new Client(new Registry([gradeSheetFlow, flow]), cache, { serverAddress });
  return new MarkingSessionController(client, flow);
}

/** Demo: open a session, send a burst, print what each station is told, and read the counts. */
export async function runMarkingSessionDemo(): Promise<void> {
  const controller = newMarkingSessionController();
  const sheet = (id: string): ExamSheet => ({ sheetId: id, candidateNumber: `cand-${id}`, stationId: "station-1" });
  await controller.openSession("2026-06-A", [sheet("s1"), sheet("s2"), sheet("s3")]);
  for (const id of ["s4", "s5"]) {
    console.log(id, await controller.sendSheet("2026-06-A", sheet(id)));
  }
  console.log(await controller.readCounts("2026-06-A"));
}

import {
  FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
  RpcLockConflictError, InitialAttribute,
  type Client,
} from "@superdurable/dex";
import {
  MAX_WAITING, type AdmitOutcome, type Counts, type SheetInput, type SheetRecord,
} from "./models.js";
import { counts, initialCountsAttribute, sheets, type MarkingSessionFlow } from "./session.js";

export type SubmitResult =
  | { status: "processed"; results: readonly AdmitOutcome[] } // "full" entries: send those again later
  | { status: "session-ended" } // refused, the session is over
  | { status: "unknown-session" }
  | { status: "retry-later"; reason: "busy" | "opening" };

export interface SessionView extends Counts {
  readonly sessionNumber: string;
  readonly ended: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The only entry points of the application: start, send sheets, read state. */
export class MarkingController {
  public constructor(
    private readonly client: Client,
    private readonly sessionFlow: MarkingSessionFlow,
  ) {}

  /** Starts a session with the first batch of sheets. Repeating the same call is safe. */
  public async startSession(sessionNumber: string, firstBatch: readonly SheetInput[]): Promise<{ started: boolean }> {
    if (firstBatch.length > MAX_WAITING) {
      throw new Error(`first batch exceeds the ${MAX_WAITING} sheets a session can keep waiting`);
    }
    try {
      await this.client.startFlow(this.sessionFlow, sessionNumber, { sessionNumber, sheets: firstBatch }, {
        requestId: `open:${sessionNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [initialCountsAttribute() as InitialAttribute<unknown>],
      });
      return { started: true };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === "FlowAlreadyStartedError") {
        return { started: false };
      }
      throw error;
    }
  }

  /** A station sends a burst of sheets for a session. */
  public async submitSheets(sessionNumber: string, batch: readonly SheetInput[]): Promise<SubmitResult> {
    // The admission RPC takes a lock and fails at once on a conflict; a short backoff absorbs bursts.
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const reply = await this.client.invokeRPCWithOptions(this.sessionFlow.admitSheets, sessionNumber, batch, {
          loadAttributeMapInstances: batch.map((sheet) => sheets.load(sheet.sheetId)),
        });
        if (reply.session === "ended") return { status: "session-ended" };
        if (reply.session === "opening") return { status: "retry-later", reason: "opening" };
        return { status: "processed", results: reply.results };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          await sleep(25 * (attempt + 1) + Math.random() * 50);
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError || error instanceof FlowNotFoundError) {
          return (await this.sessionExists(sessionNumber)) ? { status: "session-ended" } : { status: "unknown-session" };
        }
        throw error;
      }
    }
    return { status: "retry-later", reason: "busy" };
  }

  /** Graded / being graded / waiting counts of a session (also readable after it ended). */
  public async getSession(sessionNumber: string): Promise<SessionView | undefined> {
    let state: Counts | undefined;
    try {
      [state] = await this.client.getAttributes(sessionNumber, counts);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw error;
    }
    if (!state) return undefined;
    return { sessionNumber, ended: state.phase === "ended", ...state };
  }

  public async getSheet(sessionNumber: string, sheetId: string): Promise<SheetRecord | undefined> {
    try {
      const [record] = await this.client.getAttributes(sessionNumber, sheets.instance(sheetId));
      return record;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw error;
    }
  }

  private async sessionExists(sessionNumber: string): Promise<boolean> {
    try {
      await this.client.describeFlow(sessionNumber);
      return true;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return false;
      throw error;
    }
  }
}

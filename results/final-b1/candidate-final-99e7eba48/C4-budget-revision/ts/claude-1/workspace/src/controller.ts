import { Client, IdReusePolicy } from "@superdurable/dex";

import {
  BudgetRevisionRoundFlow,
  roundReport,
  roundStatus,
  type Adjustment,
  type DepartmentOutcome,
} from "./budget-revision-round-flow.js";

export interface RoundState {
  /** "running" | "complete" | "rejected" | undefined (not started yet). */
  readonly status: string | undefined;
  /** Finance-readable report; only present once the round is complete. */
  readonly report: string | undefined;
}

/**
 * Minimal controller around one BudgetRevisionRoundFlow. The process has no human decision
 * points after the start: the approval services decide, so starting the round is the only
 * user action. Everything else is reading.
 */
export class RoundController {
  public constructor(
    private readonly client: Client,
    private readonly flow: BudgetRevisionRoundFlow,
  ) {}

  /** Starts one quarterly round. The same roundId always refers to the same round (retry-safe). */
  public async startRound(roundId: string, adjustments: Adjustment[]): Promise<string> {
    await this.client.startFlow(this.flow, roundId, { adjustments }, {
      requestId: `start-${roundId}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
    });
    return roundId;
  }

  /** Reads the committed status and report without involving a Worker. */
  public async getRoundState(roundId: string): Promise<RoundState> {
    const [status, report] = await this.client.getAttributes(roundId, roundStatus, roundReport);
    return { status, report };
  }

  /** Waits for the round to end and returns every department's outcome. */
  public async waitForRound(roundId: string, timeoutMs: number): Promise<DepartmentOutcome[]> {
    const result = await this.client.waitForFlow(roundId, timeoutMs);
    if (result.status !== "completed") {
      throw new Error(`round ${roundId} ended ${result.status}`);
    }
    return result.singleOutput<DepartmentOutcome[]>();
  }
}

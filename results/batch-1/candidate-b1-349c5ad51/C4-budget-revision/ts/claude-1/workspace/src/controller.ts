import { Client, FlowNotActiveOrNotFoundError, LongPollTimeoutError } from "@superdurable/dex";
import {
  roundReport,
  roundStatus,
  type Adjustment,
  type BudgetRevisionRoundFlow,
  type RoundReport,
} from "./budget-revision-round-flow.js";

export interface RoundState {
  readonly status: string; // "not started" | "running" | "completed"
  /** Finance-readable report; absent until the round has ended. */
  readonly reportText?: string;
}

/**
 * Minimal controller. The process has no user actions: finance starts a round and
 * reads its state. Everything else is driven by the Flow.
 */
export class BudgetRoundController {
  public constructor(
    private readonly client: Client,
    private readonly flow: BudgetRevisionRoundFlow,
  ) {}

  /** Starts a round. The round ID is the Flow ID; starting the same ID again attaches to the same round. */
  public async startRound(roundId: string, adjustments: Adjustment[]): Promise<void> {
    await this.client.startFlow(this.flow, roundId, { adjustments }, {
      requestId: `start-${roundId}`,
      ignoreAlreadyStarted: true,
    });
  }

  /** Reads the round's current state from its committed attributes. */
  public async getRoundState(roundId: string): Promise<RoundState> {
    const [status, reportText] = await this.client.getAttributes(roundId, roundStatus, roundReport);
    return { status: status ?? "not started", reportText };
  }

  /** Waits for the round to end and returns its structured report; undefined if it is still open at the timeout. */
  public async waitForReport(roundId: string, timeoutMs: number): Promise<RoundReport | undefined> {
    try {
      const result = await this.client.waitForFlow(roundId, timeoutMs);
      if (result.status !== "completed") {
        throw new Error(`round ${roundId} ended ${result.status}`);
      }
      return result.singleOutput() as RoundReport;
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) {
        return undefined;
      }
      if (error instanceof FlowNotActiveOrNotFoundError) {
        throw new Error(`round ${roundId} not found`);
      }
      throw error;
    }
  }
}

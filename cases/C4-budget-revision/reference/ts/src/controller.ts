/** A minimal controller: start a revision round and read its report. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import { BudgetRevisionFlow, type RevisionReport, type RevisionRound } from "./budget-revision-flow.js";
import { FakeApprovalService, FakeSpreadsheetService } from "./spreadsheet-service.js";

export class BudgetRevisionController {
  public constructor(
    private readonly client: Client,
    private readonly flow: BudgetRevisionFlow,
  ) {}

  /** Starts one run per round; starting the same round again starts nothing new. */
  public async startRound(round: RevisionRound): Promise<string> {
    const flowId = roundFlowId(round.roundId);
    try {
      await this.client.startFlow(this.flow, flowId, round);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Waits for the round to finish and returns its report. */
  public async readReport(roundId: string): Promise<RevisionReport> {
    const result = await this.client.waitForFlow(roundFlowId(roundId));
    return result.singleOutput<RevisionReport>();
  }
}

export function roundFlowId(roundId: string): string {
  return `budget-revision-${roundId}`;
}

export function newBudgetRevisionController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): BudgetRevisionController {
  const flow = new BudgetRevisionFlow(new FakeApprovalService(), new FakeSpreadsheetService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/budget-revision", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new BudgetRevisionController(client, flow);
}

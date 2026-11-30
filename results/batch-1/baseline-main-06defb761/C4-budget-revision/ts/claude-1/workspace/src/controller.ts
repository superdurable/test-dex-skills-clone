import { FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, jsonCodec } from "@superdurable/dex";
import type { DexApplication } from "./app.js";
import { roundReport, roundState } from "./flow.js";
import type { Adjustment, RoundReport, RoundState } from "./model.js";

/**
 * Minimal controller. The process has one user action: start a round
 * (approvals and spreadsheet calls are driven by the services, not by people).
 */
export class BudgetRoundController {
  public constructor(private readonly app: DexApplication) {}

  private flowId(roundId: string): string {
    return `budget-round-${roundId}`;
  }

  /** Starts a round; a repeated call with the same roundId attaches to the same run. */
  public async startRound(roundId: string, adjustments: readonly Adjustment[]): Promise<{ flowId: string; created: boolean }> {
    const flowId = this.flowId(roundId);
    try {
      await this.app.client.startFlow(this.app.flow, flowId, { roundId, adjustments }, {
        requestId: `start-${flowId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { flowId, created: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { flowId, created: false }; // same roundId started with a different request
      }
      throw error;
    }
  }

  /** Current state: outcomes so far, plus the report once the round ended. undefined: unknown round. */
  public async getRoundState(roundId: string): Promise<{ state: RoundState; report?: RoundReport } | undefined> {
    try {
      const [state, report] = await this.app.client.getAttributes(this.flowId(roundId), roundState, roundReport);
      return state ? { state, report } : undefined;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Waits (bounded) for the round to end and returns the report. */
  public async waitForReport(roundId: string, timeoutMs: number): Promise<RoundReport> {
    const result = await this.app.client.waitForFlow(this.flowId(roundId), timeoutMs);
    if (result.status !== "completed") {
      throw new Error(`round ${roundId} ended ${result.status}`);
    }
    return result.singleOutput(roundReportCodecFor());
  }
}

function roundReportCodecFor() {
  return jsonCodec<RoundReport>({ typeName: "RoundReport", decode: (v) => v as RoundReport });
}

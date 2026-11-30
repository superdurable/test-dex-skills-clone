import { setTimeout as delay } from "node:timers/promises";
import { InitialAttribute, RpcLockConflictError, type Client } from "@superdurable/dex";
import {
  agreementState, describeAgreement, initialState,
  type ActionResult, type AdjustNext, type ParkingTreasuryAgreement, type ResolveFailure,
} from "./agreement.js";

export const TASK_QUEUE = "parking-treasury";

export class ParkingController {
  constructor(
    private readonly client: Client,
    private readonly flow: ParkingTreasuryAgreement,
  ) {}

  async start(agreementId: string, exportCount: number) {
    if (!agreementId.trim()) throw new Error("Agreement ID is required");
    if (!Number.isSafeInteger(exportCount) || exportCount < 1) {
      throw new Error("Export count must be a positive safe integer");
    }
    const runId = await this.client.startFlow(this.flow, agreementId, undefined, {
      requestId: `start:${exportCount}`,
      ignoreAlreadyStarted: true,
      taskQueue: TASK_QUEUE,
      attributes: [InitialAttribute.of(agreementState, initialState(exportCount, Date.now()))],
    });
    return { agreementId, runId, exportCount };
  }

  async state(agreementId: string) {
    const [state] = await this.client.getAttributes(agreementId, agreementState);
    if (!state) throw new Error("Agreement state is missing");
    return describeAgreement(agreementId, state);
  }

  adjustNext(agreementId: string, input: AdjustNext): Promise<ActionResult> {
    return this.withLockRetry(() => this.client.invokeRPCWithOptions(
      this.flow.adjustNext, agreementId, input,
      { requestId: `next:${input.exportNumber}:${input.action}` },
    ));
  }

  resolveFailure(agreementId: string, input: ResolveFailure): Promise<ActionResult> {
    return this.withLockRetry(() => this.client.invokeRPCWithOptions(
      this.flow.resolveFailure, agreementId, input,
      { requestId: `failure:${input.exportNumber}:${input.round}:${input.action}` },
    ));
  }

  private async withLockRetry(action: () => Promise<ActionResult>): Promise<ActionResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await action();
      } catch (error) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 6) throw error;
        await delay(20 * 2 ** attempt + Math.random() * 20);
      }
    }
  }
}

import { setTimeout as delay } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  IdReusePolicy, InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import {
  ArchiveDigitization, collection, colorProgress, digitizationId, ocrProgress,
  stopRequested, validateCollectionId, validateDigitization,
} from "./digitization.js";
import type { BranchProgress, DigitizationInput } from "./digitization.js";

function branchView(progress: BranchProgress = { boxesDone: 0, status: "ready" }) {
  return { ...progress, stoppedEarly: progress.status === "stopped" };
}

export class ArchiveController {
  constructor(
    private readonly client: Client,
    private readonly flow: ArchiveDigitization,
  ) {}

  async start(input: DigitizationInput) {
    const digitization = validateDigitization(input);
    const { collectionId, boxCount } = digitization;
    const flowId = digitizationId(collectionId);
    try {
      const runId = await this.client.startFlow(this.flow, flowId, digitization, {
        requestId: `start:${flowId}:${boxCount}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(collection, digitization)],
      });
      return { collectionId, flowId, runId };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new Error(`Digitization for ${collectionId} already exists with a different start request`, { cause: error });
      }
      throw error;
    }
  }

  async stop(collectionId: string) {
    const flowId = digitizationId(validateCollectionId(collectionId));
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.client.invokeRPCWithOptions(this.flow.requestStop, flowId, { requestId: "archive-stop" });
        return { collectionId, stopRequested: true };
      } catch (error) {
        if (error instanceof RpcLockConflictError && attempt < 8) {
          await delay(Math.min(20 * 2 ** attempt, 250));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const state = await this.status(collectionId);
          if (state.stopRequested || state.status !== "running" || error instanceof FlowClosingError) {
            return { collectionId, stopRequested: state.stopRequested };
          }
        }
        throw error;
      }
    }
  }

  async status(collectionId: string) {
    const flowId = digitizationId(validateCollectionId(collectionId));
    const info = await this.client.describeFlow(flowId);
    const [digitization, stopped, ocr, color] = await this.client.getAttributes(
      flowId, collection, stopRequested, ocrProgress, colorProgress,
    );
    return {
      collectionId,
      flowId,
      runId: info.runId,
      boxCount: digitization?.boxCount,
      status: info.status,
      stopRequested: stopped ?? false,
      ocr: branchView(ocr),
      colorCorrection: branchView(color),
    };
  }
}

/** A minimal controller: start a digitization, stop it, and read each kind's progress. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import {
  ArchiveDigitizationFlow,
  cleanupBoxesDone,
  cleanupStoppedEarly,
  ocrBoxesDone,
  ocrStoppedEarly,
  type DigitizationRequest,
} from "./archive-digitization-flow.js";
import { FakeColorCorrectionService, FakeOcrService } from "./digitization-services.js";

export interface KindProgress {
  readonly boxesDone: number;
  readonly stoppedEarly: boolean;
}

export interface DigitizationProgress {
  readonly textRecognition: KindProgress;
  readonly imageCleanUp: KindProgress;
}

export function digitizationFlowId(collectionId: string): string {
  return `digitize-${collectionId}`;
}

export class ArchiveDigitizationController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ArchiveDigitizationFlow,
  ) {}

  /** Starts one digitization per collection; starting it again starts nothing new. */
  public async startDigitization(request: DigitizationRequest): Promise<string> {
    const flowId = digitizationFlowId(request.collectionId);
    try {
      await this.client.startFlow(this.flow, flowId, request);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** The archivist's stop: each kind finishes its current box and starts no other. */
  public async stopDigitization(collectionId: string): Promise<void> {
    await this.client.invokeRPC(this.flow.stopDigitization, digitizationFlowId(collectionId));
  }

  /** Reads how many boxes each kind has done and whether it stopped early. */
  public async readProgress(collectionId: string): Promise<DigitizationProgress> {
    const [ocrDone, ocrStopped, cleanupDone, cleanupStopped] = await this.client.getAttributes(
      digitizationFlowId(collectionId),
      ocrBoxesDone,
      ocrStoppedEarly,
      cleanupBoxesDone,
      cleanupStoppedEarly,
    );
    return {
      textRecognition: { boxesDone: ocrDone ?? 0, stoppedEarly: ocrStopped ?? false },
      imageCleanUp: { boxesDone: cleanupDone ?? 0, stoppedEarly: cleanupStopped ?? false },
    };
  }
}

export function newArchiveDigitizationController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): ArchiveDigitizationController {
  const flow = new ArchiveDigitizationFlow(new FakeOcrService(), new FakeColorCorrectionService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/archive-digitization", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new ArchiveDigitizationController(client, flow);
}

import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  IdReusePolicy,
  Registry,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import { DigitizationFlow, KINDS, MAX_BOXES, kindProgress, totalBoxes, type KindStatus } from "./digitization-flow.js";
import { fixedServices, type BoxServices } from "./services.js";

export interface KindState {
  readonly boxesDone: number;
  readonly status: KindStatus | "not-started";
  readonly stoppedEarly: boolean;
}

export interface DigitizationState {
  readonly collectionId: string;
  readonly totalBoxes: number | undefined;
  readonly ocr: KindState;
  readonly color: KindState;
  /** True once the Flow has closed: both kinds finished, stopped, or failed. */
  readonly finished: boolean;
}

const flowIdFor = (collectionId: string): string => `digitization-${collectionId}`;

/** Minimal controller: starts a digitization, stops it, reads its state. */
export class DigitizationController {
  private constructor(
    private readonly flow: DigitizationFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async create(
    serverAddress: string,
    blobCacheDirectory: string,
    services: BoxServices = fixedServices,
  ): Promise<DigitizationController> {
    const flow = new DigitizationFlow(services);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    return new DigitizationController(flow, new Client(registry, blobCache, { serverAddress }), worker, blobCache);
  }

  /** Starts once per collection. Calling again, or after a restart, attaches to the same run. */
  public async startDigitization(collectionId: string, boxCount: number): Promise<void> {
    if (!Number.isInteger(boxCount) || boxCount < 0 || boxCount > MAX_BOXES) {
      throw new RangeError(`boxCount must be an integer from 0 to ${MAX_BOXES}`);
    }
    try {
      await this.client.startFlow(this.flow, flowIdFor(collectionId), { collectionId, boxCount }, {
        requestId: `start-${collectionId}`,
        idReusePolicy: IdReusePolicy.DISALLOW,
        ignoreAlreadyStarted: true,
      });
    } catch (error: unknown) {
      // A finished collection keeps its Flow ID, so it is never digitized twice.
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }

  /** Stops both kinds after their current box. Returns false when the digitization already ended. */
  public async stopDigitization(collectionId: string): Promise<boolean> {
    try {
      await this.client.invokeRPC(this.flow.stopDigitization, flowIdFor(collectionId));
      return true;
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return false;
      throw error;
    }
  }

  public async getState(collectionId: string): Promise<DigitizationState> {
    const flowId = flowIdFor(collectionId);
    const [total, ocrDone, ocrStatus, colorDone, colorStatus] = await this.client.getAttributes(
      flowId,
      totalBoxes,
      kindProgress.ocr.boxesDone,
      kindProgress.ocr.status,
      kindProgress.color.boxesDone,
      kindProgress.color.status,
    );
    const info = await this.client.describeFlow(flowId);
    const kindState = (done: number | undefined, status: string | undefined): KindState => ({
      boxesDone: done ?? 0,
      status: (status as KindStatus | undefined) ?? "not-started",
      stoppedEarly: status === "stopped",
    });
    return {
      collectionId,
      totalBoxes: total,
      ocr: kindState(ocrDone, ocrStatus),
      color: kindState(colorDone, colorStatus),
      finished: info.status !== "running",
    };
  }

  /** Test and demo aid: waits for the digitization to close. */
  public async waitUntilFinished(collectionId: string, timeoutMs: number): Promise<void> {
    await this.client.waitForFlow(flowIdFor(collectionId), timeoutMs);
  }

  public async close(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }
}

export { KINDS };

import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  LongPollTimeoutError, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MeterReadingsFlow, acceptedSequences, failedCount, handledCount, meterFlowId, receivedCount,
  type Admission, type MeterProgress, type Reading,
} from "./meter-readings-flow.ts";
import { fixedServices, type Services } from "./services.ts";

export class MeterController {
  private constructor(
    private readonly flow: MeterReadingsFlow,
    private readonly client: Client,
    private readonly stopAll: () => Promise<void>,
  ) {}

  /** Starts the Worker and Client. */
  public static async start(serverAddress: string, services: Services = fixedServices): Promise<MeterController> {
    const flow = new MeterReadingsFlow(services);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "meters-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new MeterController(flow, client, async () => {
      await worker.close();
      await client.close();
      blobCache.close();
    });
  }

  public async stop(): Promise<void> {
    await this.stopAll();
  }

  /**
   * User action: the gateway hands over one reading. Safe to repeat for the same reading.
   * Queues it on the meter's open run, or starts a new run when none is open
   * (never opened, or closed just before). Always ends with the reading accepted.
   */
  public async ingestReading(reading: Reading): Promise<Admission> {
    const flowId = meterFlowId(reading.meterId);
    const requestId = `reading-${reading.meterId}-${reading.sequence}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.acceptReading, flowId, reading, {
          requestId,
          lockAttributeMapInstances: [acceptedSequences.lock(String(reading.sequence))],
          loadAttributeMapInstances: [acceptedSequences.load(String(reading.sequence))],
        });
      } catch (error: unknown) {
        if (error instanceof FlowClosingError) {
          await this.waitUntilClosed(flowId);
          continue;
        }
        if (error instanceof RpcLockConflictError) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
          continue;
        }
        if (!(error instanceof FlowNotActiveOrNotFoundError)) {
          throw error;
        }
      }
      // No open run: start one that already contains this reading.
      try {
        await this.client.startFlow(this.flow, flowId, reading, {
          requestId,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          attributes: MeterReadingsFlow.initialAttributes(reading),
        });
        return "accepted";
      } catch (error: unknown) {
        if (!(error instanceof FlowAlreadyStartedError)) {
          throw error;
        }
        // Another reading opened the run first: queue this one on it.
      }
    }
    throw new Error(`reading ${requestId} could not be admitted`);
  }

  /** User action (operator view): how many readings of the meter's current burst are done. */
  public async getProgress(meterId: string): Promise<MeterProgress | undefined> {
    try {
      const [received, handled, failed] = await this.client.getAttributes(
        meterFlowId(meterId), receivedCount, handledCount, failedCount,
      );
      if (received === undefined) return undefined;
      return { received: Number(received), handled: Number(handled ?? 0n), failed: Number(failed ?? 0n) };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === "FlowNotFoundError") return undefined;
      throw error;
    }
  }

  /** Waits (bounded) until the meter has no open run. */
  public async waitUntilIdle(meterId: string, timeoutMs: number): Promise<boolean> {
    return this.waitUntilClosed(meterFlowId(meterId), timeoutMs);
  }

  private async waitUntilClosed(flowId: string, timeoutMs = 30_000): Promise<boolean> {
    try {
      await this.client.waitForFlow(flowId, timeoutMs);
      return true;
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) return false;
      if (error instanceof FlowNotActiveOrNotFoundError) return true;
      throw error;
    }
  }
}

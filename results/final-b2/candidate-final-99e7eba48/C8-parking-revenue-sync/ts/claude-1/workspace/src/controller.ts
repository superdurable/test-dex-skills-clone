import {
  Client, Registry, RpcLockConflictError, Worker, openBlobCache, stringCodec,
  type BlobCache,
} from "@superdurable/dex";
import { ParkingTreasurySyncFlow, progressAttribute, toStatus, type AgreementStatus } from "./flow.js";
import { fixedLedgerService, fixedTakingsService, type LedgerService, type TakingsService } from "./services.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ControllerOptions {
  readonly serverAddress: string;
  readonly takings?: TakingsService;
  readonly ledger?: LedgerService;
}

/** Minimal controller: starts agreements, triggers every operator action, reads state. */
export class ParkingSyncController {
  private constructor(
    private readonly flow: ParkingTreasurySyncFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async create(options: ControllerOptions): Promise<ParkingSyncController> {
    const flow = new ParkingTreasurySyncFlow(options.takings ?? fixedTakingsService, options.ledger ?? fixedLedgerService);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "parking-sync-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
    return new ParkingSyncController(flow, client, worker, blobCache);
  }

  /** Start one agreement of `totalExports` exports; the agreement ID is its Flow ID. */
  public async startAgreement(agreementId: string, totalExports: number): Promise<void> {
    await this.client.startFlow(this.flow, agreementId, { totalExports }, {
      requestId: `start-${agreementId}`,
      ignoreAlreadyStarted: true,
    });
  }

  public exportNow(agreementId: string): Promise<string> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.requestExportNow, agreementId));
  }

  public skipNextExport(agreementId: string): Promise<string> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.requestSkipNextExport, agreementId));
  }

  public retryFailedExport(agreementId: string, exportNumber: number): Promise<string> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.retryFailedExport, agreementId, exportNumber));
  }

  public skipFailedExport(agreementId: string, exportNumber: number): Promise<string> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.skipFailedExport, agreementId, exportNumber));
  }

  /** Exports done, and the failed exports (with reason) waiting for a decision. Works on closed runs too. */
  public async getStatus(agreementId: string): Promise<AgreementStatus | undefined> {
    const [progress] = await this.client.getAttributes(agreementId, progressAttribute);
    return progress === undefined ? undefined : toStatus(progress);
  }

  /** Resolves with the closing result when the agreement has ended; throws LongPollTimeoutError while open. */
  public async waitForEnd(agreementId: string, timeoutMs: number): Promise<string> {
    const result = await this.client.waitForFlow(agreementId, timeoutMs);
    if (result.status !== "completed") throw new Error(`${agreementId} ended ${result.status}`);
    return result.singleOutput(stringCodec);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  /** A Step may hold the progress lock for a moment; the RPC is then rejected untouched, so retrying is safe. */
  private async withLockRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  }
}

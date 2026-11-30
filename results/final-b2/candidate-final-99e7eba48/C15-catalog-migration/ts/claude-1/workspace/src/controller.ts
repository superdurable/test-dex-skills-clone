import { Client, FlowNotActiveOrNotFoundError, Registry, Worker, jsonCodec, openBlobCache } from "@superdurable/dex";
import { CatalogMigrationFlow, readingFinished, recordsRead, recordsWritten, type MigrationReport } from "./migration-flow.js";
import type { NewCatalog, OldCatalogExport } from "./services.js";

export interface MigrationProgress {
  readonly recordsRead: number;
  readonly recordsWritten: number;
  readonly readingFinished: boolean;
}
const reportCodec = jsonCodec<MigrationReport>({ typeName: "MigrationReport" });
const flowIdOf = (migrationNumber: number) => `catalog-migration-${migrationNumber}`;

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class MigrationController {
  private constructor(
    private readonly flow: CatalogMigrationFlow,
    private readonly client: Client,
    private readonly stopAll: () => Promise<void>,
  ) {}

  public static async create(serverAddress: string, blobCacheDirectory: string,
    oldCatalog: OldCatalogExport, newCatalog: NewCatalog): Promise<MigrationController> {
    const flow = new CatalogMigrationFlow(oldCatalog, newCatalog);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 30 });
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
    return new MigrationController(flow, client, async () => {
      await worker.close(); await client.close(); blobCache.close();
    });
  }

  /** User action: start the migration of one branch. Starting twice with the same number attaches to the same run. */
  public async startMigration(migrationNumber: number, branchId: string): Promise<void> {
    const flowId = flowIdOf(migrationNumber);
    await this.client.startFlow(this.flow, flowId, { migrationNumber, branchId }, {
      requestId: `start-${flowId}`,
      ignoreAlreadyStarted: true,
    });
  }

  /** User action: view progress (records read / written). Works while running and after completion. */
  public async getProgress(migrationNumber: number): Promise<MigrationProgress> {
    const [read, written, finished] = await this.client.getAttributes(
      flowIdOf(migrationNumber), recordsRead, recordsWritten, readingFinished);
    return { recordsRead: read ?? 0, recordsWritten: written ?? 0, readingFinished: finished ?? false };
  }

  /** Waits (up to timeoutMs) for the final report: records read and records written. */
  public async getFinalReport(migrationNumber: number, timeoutMs: number): Promise<MigrationReport> {
    const result = await this.client.waitForFlow(flowIdOf(migrationNumber), timeoutMs);
    if (result.status !== "completed") throw new Error(`migration ${migrationNumber} ended ${result.status}`);
    return result.singleOutput(reportCodec);
  }

  public stop(): Promise<void> { return this.stopAll(); }
}
export { FlowNotActiveOrNotFoundError };

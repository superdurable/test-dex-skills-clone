import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, IdReusePolicy, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { CatalogMigrationFlow, recordsRead, recordsWritten, type MigrationReport } from "./migration-flow.js";
import { FakeNewCatalog, FakeOldCatalog } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

/** Minimal controller: start the migration, read its progress, wait for the report. */
export async function bootstrap(newCatalog = new FakeNewCatalog()) {
  const flow = new CatalogMigrationFlow(new FakeOldCatalog(), newCatalog);
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), "migration-cache-"));
  const blobCache = openBlobCache({ directory: dir, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) { await worker.close(); blobCache.close(); throw e; }
  const client = new Client(registry, blobCache, { serverAddress });
  const flowIdOf = (n: number) => `catalog-migration-${n}`;

  return {
    newCatalog,
    /** User action: start the migration of one branch. Safe to repeat. */
    async startMigration(migrationNumber: number, branchId: string): Promise<void> {
      try {
        await client.startFlow(flow, flowIdOf(migrationNumber), { migrationNumber, branchId }, {
          requestId: `start-${flowIdOf(migrationNumber)}`,
          idReusePolicy: IdReusePolicy.DISALLOW,
        });
      } catch (e) { if (!(e instanceof FlowAlreadyStartedError)) throw e; }
    },
    /** User action: librarians view progress (committed counts; written is updated per page). */
    async getProgress(migrationNumber: number): Promise<{ read: number; written: number }> {
      const [read, written] = await client.getAttributes(flowIdOf(migrationNumber), recordsRead, recordsWritten);
      return { read: read ?? 0, written: written ?? 0 };
    },
    /** Resolves with the final report once everything read has been written. */
    async waitForReport(migrationNumber: number, timeoutMs: number): Promise<MigrationReport> {
      const result = await client.waitForFlow(flowIdOf(migrationNumber), timeoutMs);
      if (result.status !== "completed") throw new Error(`migration ${migrationNumber} ended ${result.status}`);
      return result.singleOutput() as MigrationReport;
    },
    async stop(): Promise<void> {
      await worker.close(); await client.close(); blobCache.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await bootstrap();
  try {
    await app.startMigration(7, "branch-north");
    console.log("progress", await app.getProgress(7));
    console.log("report", await app.waitForReport(7, 60_000));
    console.log("progress", await app.getProgress(7), "writes", app.newCatalog.written.length);
  } finally { await app.stop(); }
}

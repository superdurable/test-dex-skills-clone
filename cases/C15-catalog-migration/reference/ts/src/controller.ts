/** A minimal controller: start a migration, read its counts, and wait for its report. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import {
  CatalogMigrationFlow,
  recordsRead,
  recordsWritten,
  type CatalogMigration,
  type MigrationReport,
} from "./catalog-migration-flow.js";
import { FakeNewCatalog, FakeOldCatalogExport } from "./catalog-services.js";

export interface MigrationProgress {
  readonly recordsRead: number;
  readonly recordsWritten: number;
}

export class CatalogMigrationController {
  public constructor(
    private readonly client: Client,
    private readonly flow: CatalogMigrationFlow,
  ) {}

  /** Starts one run per migration number; starting it again starts nothing new. */
  public async startMigration(migration: CatalogMigration): Promise<string> {
    const flowId = migrationFlowId(migration.migrationNumber);
    try {
      await this.client.startFlow(this.flow, flowId, migration);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Reads how many records have been read and written so far. */
  public async readProgress(migrationNumber: string): Promise<MigrationProgress> {
    const [read, written] = await this.client.getAttributes(
      migrationFlowId(migrationNumber),
      recordsRead,
      recordsWritten,
    );
    return { recordsRead: read ?? 0, recordsWritten: written ?? 0 };
  }

  /** Waits for the migration to finish and returns its report. */
  public async waitForReport(migrationNumber: string): Promise<MigrationReport> {
    const result = await this.client.waitForFlow(migrationFlowId(migrationNumber));
    return result.singleOutput<MigrationReport>();
  }
}

export function migrationFlowId(migrationNumber: string): string {
  return `catalog-migration-${migrationNumber}`;
}

export function newCatalogMigrationController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): CatalogMigrationController {
  const flow = new CatalogMigrationFlow(new FakeOldCatalogExport(), new FakeNewCatalog());
  const cache = openBlobCache({ directory: ".dex-blob-cache/catalog-migration", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new CatalogMigrationController(client, flow);
}

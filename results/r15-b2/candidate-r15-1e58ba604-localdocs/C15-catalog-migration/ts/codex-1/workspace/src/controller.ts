import { createHash } from "node:crypto";
import { FlowAlreadyStartedError, InitialAttribute, LongPollTimeoutError } from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import {
  exportFinished, migrationIdentity, parseMigrationRequest, recordsRead, recordsWritten,
} from "./migration.js";
import type { CatalogMigration, MigrationRequest, MigrationResult } from "./migration.js";

function flowIdFor(migrationNumber: string): string {
  if (!migrationNumber.trim()) throw new TypeError("A migration number is required");
  return `catalog-migration-${encodeURIComponent(migrationNumber)}`;
}

export class MigrationController {
  constructor(private readonly client: Client, private readonly flow: CatalogMigration) {}

  async start(request: MigrationRequest) {
    const input = parseMigrationRequest(request);
    const flowId = flowIdFor(input.migrationNumber);
    const requestId = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    try {
      const runId = await this.client.startFlow(this.flow, flowId, input, {
        requestId,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(migrationIdentity, input)],
      });
      return { ...input, flowId, runId };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new Error(`Migration number ${input.migrationNumber} is already in use`, { cause: error });
      }
      throw error;
    }
  }

  async status(migrationNumber: string) {
    const flowId = flowIdFor(migrationNumber);
    const info = await this.client.describeFlow(flowId);
    const [request, read, written, finished] = await this.client.getAttributes(
      flowId, migrationIdentity, recordsRead, recordsWritten, exportFinished,
    );
    return {
      migrationNumber,
      branchId: request?.branchId,
      flowId,
      runId: info.runId,
      status: info.status,
      exportFinished: finished ?? false,
      recordsRead: read ?? 0,
      recordsWritten: written ?? 0,
    };
  }

  async wait(migrationNumber: string): Promise<MigrationResult> {
    const flowId = flowIdFor(migrationNumber);
    while (true) {
      try {
        const result = await this.client.waitForFlow(flowId, 30_000);
        if (result.status !== "completed") {
          throw new Error(`Migration ${migrationNumber} ended ${result.status}${
            result.errorMessage ? ` (${result.errorMessage})` : ""
          }`);
        }
        return result.singleOutput<MigrationResult>();
      } catch (error) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
      }
    }
  }
}

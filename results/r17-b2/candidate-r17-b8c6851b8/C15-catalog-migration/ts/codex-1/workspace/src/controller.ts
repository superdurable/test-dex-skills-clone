import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  Client,
  FlowAlreadyStartedError,
  IdReusePolicy,
  InitialAttribute,
  LongPollTimeoutError,
  openBlobCache,
} from "@superdurable/dex";
import {
  branchId,
  exportFinished,
  migrationNumber,
  recordsRead,
  recordsWritten,
  type CatalogMigration,
  type MigrationResult,
} from "./migration.js";
import { migrationRuntime } from "./runtime.js";

const flowIdFor = (number: string): string => `catalog-migration-${number}`;
const USAGE = "Usage: npm run migration -- start <migration-number> <branch-id> | status <migration-number> | wait <migration-number>";

class MigrationController {
  constructor(private readonly client: Client, private readonly flow: CatalogMigration) {}

  async start(number: string, branch: string) {
    const flowId = flowIdFor(number);
    const requestId = createHash("sha256").update(JSON.stringify([number, branch])).digest("hex");
    try {
      const runId = await this.client.startFlow(this.flow, flowId, undefined, {
        requestId,
        idReusePolicy: IdReusePolicy.DISALLOW,
        ignoreAlreadyStarted: true,
        attributes: [
          InitialAttribute.of(migrationNumber, number),
          InitialAttribute.of(branchId, branch),
          InitialAttribute.of(recordsRead, 0),
          InitialAttribute.of(recordsWritten, 0),
          InitialAttribute.of(exportFinished, false),
        ],
      });
      return { migrationNumber: number, branchId: branch, flowId, runId };
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      throw new Error(`Migration number ${number} is already in use`, { cause: error });
    }
  }

  async status(number: string) {
    const flowId = flowIdFor(number);
    const { runId, status } = await this.client.describeFlow(flowId);
    const [migration, branch, read, written, finished] = await this.client.getFlowRunAttributes(
      flowId, runId, migrationNumber, branchId, recordsRead, recordsWritten, exportFinished,
    );
    return {
      migrationNumber: migration, branchId: branch, flowId, runId, status,
      recordsRead: read, recordsWritten: written, exportFinished: finished,
    };
  }

  async wait(number: string): Promise<MigrationResult> {
    const flowId = flowIdFor(number);
    for (;;) {
      try {
        const result = await this.client.waitForFlow(flowId, 30_000);
        if (result.status !== "completed") {
          throw new Error(`Migration ${number} ended with status ${result.status}${
            result.errorMessage ? `: ${result.errorMessage}` : ""}`);
        }
        return result.singleOutput<MigrationResult>();
      } catch (error) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
      }
    }
  }
}

async function main(args: string[]): Promise<void> {
  const [command, number, branch] = args;
  const isStart = command === "start";
  if (command !== "start" && command !== "status" && command !== "wait" ||
      args.length !== (isStart ? 3 : 2) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(number ?? "") ||
      (isStart && (!branch?.trim() || branch === "." || branch === ".."))) {
    throw new Error(USAGE);
  }

  const { registry, flow, serverAddress, dataDirectory } = migrationRuntime();
  const cacheDirectory = resolve(dataDirectory, "controller-cache");
  await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 32 * 1024 ** 2 });
  const client = new Client(registry, cache, { serverAddress });
  try {
    const controller = new MigrationController(client, flow);
    const result = isStart ? await controller.start(number, branch) :
      command === "status" ? await controller.status(number) :
      await controller.wait(number);
    console.log(JSON.stringify(result));
  } finally {
    try {
      await client.close();
    } finally {
      cache.close();
    }
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

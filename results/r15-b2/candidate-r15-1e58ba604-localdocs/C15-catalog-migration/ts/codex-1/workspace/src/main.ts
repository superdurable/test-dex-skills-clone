import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { CatalogServices } from "./catalog.js";
import { MigrationController } from "./controller.js";
import { CatalogMigration } from "./migration.js";

const usage = [
  "node dist/main.js worker",
  "node dist/main.js start <migration-number> <branch-id>",
  "node dist/main.js status <migration-number>",
  "node dist/main.js wait <migration-number>",
].join("\n");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const dataDirectory = resolve(process.env.MIGRATION_DATA_DIR ?? ".runtime/app");

async function runWorker(): Promise<void> {
  const catalogUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!catalogUrl) throw new Error("The Worker requires DEX_TEST_SERVICES_URL");
  const catalog = new CatalogServices(catalogUrl);
  const { PageSpool } = await import("./spool.js");
  const spool = new PageSpool(resolve(dataDirectory, "export-pages.sqlite"));
  try {
    const registry = new Registry([new CatalogMigration(() => ({ catalog, spool }))]);
    const cache = openBlobCache({
      directory: resolve(dataDirectory, "worker-cache"),
      maxBytes: 64 * 1024 ** 2,
    });
    try {
      const worker = new Worker(registry, cache, { serverAddress, pull: { maxConcurrentTasks: 8 } });
      let requestStop!: () => void;
      const stopped = new Promise<void>((resolveStop) => { requestStop = resolveStop; });
      process.once("SIGINT", requestStop);
      process.once("SIGTERM", requestStop);
      try {
        await worker.start();
        await worker.waitPullRegistered({ timeoutMs: 30_000 });
        console.log(`Catalog migration Worker ready (PID ${process.pid}) at ${serverAddress}`);
        await stopped;
      } finally {
        process.removeListener("SIGINT", requestStop);
        process.removeListener("SIGTERM", requestStop);
        await worker.close();
      }
    } finally {
      cache.close();
    }
  } finally {
    spool.close();
  }
}

async function main([command, migrationNumber, branchId, ...extra]: string[]): Promise<void> {
  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }
  if (command === "worker" && migrationNumber === undefined) {
    await runWorker();
    return;
  }
  if (extra.length || !migrationNumber ||
      !(command === "start" ? branchId : (command === "status" || command === "wait") && branchId === undefined)) {
    throw new Error(usage);
  }

  const flow = new CatalogMigration(() => { throw new Error("This process only runs the controller"); });
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: resolve(dataDirectory, "client-cache"),
    maxBytes: 16 * 1024 ** 2,
  });
  try {
    const client = new Client(registry, cache, { serverAddress });
    try {
      const controller = new MigrationController(client, flow);
      const result = command === "start"
        ? await controller.start({ migrationNumber, branchId: branchId! })
        : command === "status"
          ? await controller.status(migrationNumber)
          : await controller.wait(migrationNumber);
      console.log(JSON.stringify(result));
    } finally {
      await client.close();
    }
  } finally {
    cache.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

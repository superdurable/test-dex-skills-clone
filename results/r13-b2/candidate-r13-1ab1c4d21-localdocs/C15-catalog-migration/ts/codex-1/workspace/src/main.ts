import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { CatalogServices } from "./catalog.js";
import { createMigrationController } from "./controller.js";
import { CatalogMigration } from "./migration.js";
import { ExportSpool } from "./spool.js";

function catalogBaseUrl(): URL {
  const value = process.env.DEX_TEST_SERVICES_URL;
  if (!value) throw new Error("Set DEX_TEST_SERVICES_URL to the catalog service base URL");
  const baseUrl = new URL(value);
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.search || baseUrl.hash) {
    throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
  }
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  return baseUrl;
}

async function main(): Promise<void> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT must be an integer from 0 to 65535");
  }
  const catalogs = new CatalogServices(catalogBaseUrl());
  const dataDirectory = resolve(process.env.MIGRATION_DATA_DIR ?? ".runtime/app");
  await mkdir(dataDirectory, { recursive: true });

  const spool = new ExportSpool(join(dataDirectory, "export.sqlite"));
  try {
    const flow = new CatalogMigration(catalogs, spool);
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: join(dataDirectory, "dex-cache"), maxBytes: 64 << 20 });
    try {
      const worker = new Worker(registry, cache, { serverAddress, pull: { maxConcurrentTasks: 8 } });
      const client = new Client(registry, cache, { serverAddress });
      try {
        await worker.start();
        await worker.waitPullRegistered({ timeoutMs: 30_000 });
        const server = createMigrationController(client, flow);
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP controller address");
        console.log(`Migration controller listening on http://127.0.0.1:${address.port}`);

        await new Promise<void>((resolveShutdown) => {
          const stop = (): void => resolveShutdown();
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((error) => error ? rejectClose(error) : resolveClose());
        });
      } finally {
        try {
          await worker.close();
        } finally {
          await client.close();
        }
      }
    } finally {
      cache.close();
    }
  } finally {
    spool.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { Fieldwork } from "./fieldwork.js";
import { PanelService } from "./panel-service.js";
import { Study } from "./study.js";

function positiveInteger(name: string, defaultValue: number): number {
  const value = Number(process.env[name] ?? defaultValue);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function main(): Promise<void> {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is required");
  const panel = new PanelService(new URL(`${url.replace(/\/+$/, "")}/`));
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = positiveInteger("PORT", 8080);
  const pollIntervalMs = positiveInteger("POLL_INTERVAL_MS", 10_000);

  const fieldwork = new Fieldwork(panel, pollIntervalMs);
  const study = new Study((): Client => client, fieldwork, pollIntervalMs);
  const registry = new Registry([fieldwork, study]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 128 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 64, reservedRpcTasks: 12 },
  });
  const controller = createController(client, study, fieldwork);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
    console.log(`Panel studies listening on http://127.0.0.1:${port} (PID ${process.pid})`);
    await new Promise<void>(resolve => {
      const stop = () => {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    try {
      if (controller.listening) {
        controller.close();
        await once(controller, "close");
      }
    } finally {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
        }
      }
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

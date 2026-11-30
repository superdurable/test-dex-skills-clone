import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { FieldworkFlow, FieldworkJobs } from "./fieldwork.js";
import { PanelService } from "./panel-service.js";
import { StudyFlow } from "./study.js";

function integerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

async function main(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const baseUrl = new URL(serviceUrl);
  if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("Panel service URL must use HTTP or HTTPS");

  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const host = process.env.CONTROLLER_HOST ?? "127.0.0.1";
  const port = integerSetting("CONTROLLER_PORT", 8080, 1, 65_535);
  const panelPollMs = integerSetting("PANEL_POLL_MS", 5_000, 1_000, 3_600_000);
  const studyPollMs = integerSetting("STUDY_POLL_MS", 2_000, 1_000, 3_600_000);

  const fieldwork = new FieldworkFlow(new PanelService(baseUrl), panelPollMs);
  const jobs = new FieldworkJobs((): Client => client, fieldwork);
  const studies = new StudyFlow(jobs, studyPollMs);
  const registry = new Registry([studies, fieldwork]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache", maxBytes: 128 * 1024 * 1024 });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 24, reservedRpcTasks: 8 },
  });
  const server = createController(client, studies, jobs);

  async function close(): Promise<void> {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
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

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    server.listen(port, host);
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }

  const shutdown = () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    close().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  console.log(`Controller listening on http://${host}:${port} (PID ${process.pid})`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { FieldworkAccess } from "./fieldwork-access.js";
import { FieldworkFlow } from "./fieldwork.js";
import { PanelService } from "./panel-service.js";
import { StudyFlow } from "./study.js";

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function main() {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const panel = new PanelService(new URL(baseUrl));
  const panelPollMs = positiveInteger("PANEL_POLL_SECONDS", 15) * 1000;
  const studyPollMs = positiveInteger("STUDY_POLL_SECONDS", 5) * 1000;
  const port = positiveInteger("PORT", 8080);
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";

  const fieldworkFlow = new FieldworkFlow(panel, panelPollMs);
  const fieldwork = new FieldworkAccess(() => client, fieldworkFlow);
  const study = new StudyFlow(fieldwork, studyPollMs);
  const registry = new Registry([fieldworkFlow, study]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blobs", maxBytes: 64 * 1024 * 1024 });
  const client: Client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 48, minOpenSlots: 12, reservedRpcTasks: 6 },
  });
  const controller = createController(client, study, fieldwork);

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
    console.log(`Survey studies listening on http://127.0.0.1:${port} (PID ${process.pid})`);
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
  } finally {
    if (controller.listening) await new Promise<void>((resolve) => controller.close(() => resolve()));
    await worker.close();
    await client.close();
    cache.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

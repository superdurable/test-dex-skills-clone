import { once } from "node:events";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { controller } from "./controller.js";
import { FieldworkFlow } from "./fieldwork.js";
import { PanelService } from "./panel-service.js";
import { StudyFlow } from "./study.js";

function integerSetting(name: string, defaultValue: number, minimum = 1): number {
  const value = Number(process.env[name] ?? defaultValue);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  }
  return value;
}

function pollSetting(name: string, defaultValue: number): number {
  const value = integerSetting(name, defaultValue, 1000);
  if (value % 1000 !== 0) throw new Error(`${name} must be a whole number of seconds in milliseconds`);
  return value;
}

async function main(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const service = new PanelService(new URL(serviceUrl));
  const port = integerSetting("PORT", 3000, 0);
  const host = process.env.HOST ?? "127.0.0.1";
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";

  let client: Client;
  const fieldwork = new FieldworkFlow(service, pollSetting("PANEL_POLL_MS", 5000));
  const studies = new StudyFlow(() => client, fieldwork, pollSetting("STUDY_POLL_MS", 2000));
  const registry = new Registry([fieldwork, studies]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache", maxBytes: 256 * 1024 * 1024 });
  client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 48, reservedRpcTasks: 8 },
  });
  const http = controller(client, studies, fieldwork, () => worker.pullRegistrationState().isReady);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    http.listen(port, host);
    await once(http, "listening");
    console.log("Panel studies controller listening", http.address());
  } catch (error) {
    await worker.close();
    await client.close();
    cache.close();
    throw error;
  }

  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    http.close(error => {
      (async () => {
        await worker.close();
        await client.close();
        cache.close();
        if (error) throw error;
      })().catch(fail);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function fail(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

main().catch(fail);

import { mkdir } from "node:fs/promises";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AccountAccess, AccountIntakeFlow } from "./account-flow.js";
import { createController } from "./controller.js";
import { TranslationJobFlow } from "./job-flow.js";
import { isDexError, isMissing } from "./model.js";
import { TranslationSubmissionFlow } from "./submission-flow.js";
import { TranslationVendor } from "./vendor.js";

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
if (!vendorUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const url = new URL(vendorUrl);
if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Expected an HTTP vendor URL");

const serverAddress = process.env.DEX_SERVER_ADDRESS || "127.0.0.1:8801";
const listenPort = intEnv("PORT", 3000, 0, 65535);
const pollMs = intEnv("TRANSLATION_POLL_SECONDS", 2, 1, 60) * 1_000;
const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR || ".dex-translation-cache";
const capacity = intEnv("DEX_WORKER_SLOTS", 128, 4, 1024);

let client: Client;
const accountFlow = new AccountIntakeFlow({
  async status(job): Promise<"open" | "settled" | "uncertain"> {
    try {
      const latest = await client.describeFlow(job.translationNumber);
      // ID reuse cannot start a newer run while the watched run is open.
      if (latest.runId === job.runId && latest.status === "running") return "open";
      const { progress } = await client.invokeRPC(jobFlow.readJob, job.translationNumber, job.runId);
      return ["translating", "settling"].includes(progress.phase) ? "uncertain" : "settled";
    } catch (error) {
      if (isMissing(error)) return "uncertain";
      if (isDexError(error)) return "open";
      throw error;
    }
  },
}, pollMs);
const jobFlow = new TranslationJobFlow(new AccountAccess(() => client, accountFlow), new TranslationVendor(url), pollMs);
const submissionFlow = new TranslationSubmissionFlow(() => client, jobFlow);
const registry = new Registry([submissionFlow, accountFlow, jobFlow]);

await mkdir(cacheDirectory, { recursive: true });
const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
client = new Client(registry, blobCache, { serverAddress });
const worker = new Worker(registry, blobCache, {
  serverAddress,
  pull: { maxConcurrentTasks: capacity, reservedRpcTasks: Math.min(12, capacity - 1), stopDrainTimeoutMs: 1_000 },
});
const controller = createController(client, submissionFlow, jobFlow, accountFlow);

async function stop(): Promise<void> {
  if (controller.listening) await new Promise<void>(resolve => controller.close(() => resolve()));
  try {
    await worker.close();
  } finally {
    try { await client.close(); } finally { blobCache.close(); }
  }
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const boundPort = await new Promise<number>((resolve, reject) => {
    controller.once("error", reject);
    controller.listen(listenPort, "127.0.0.1", () => {
      controller.removeListener("error", reject);
      const address = controller.address();
      if (address && typeof address !== "string") resolve(address.port);
      else reject(new Error("Controller failed to bind a TCP port"));
    });
  });
  console.log(`Translation controller listening at http://127.0.0.1:${boundPort} (PID ${process.pid})`);
  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    stop().catch(error => { console.error(error); process.exitCode = 1; });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
} catch (error) {
  await stop();
  throw error;
}

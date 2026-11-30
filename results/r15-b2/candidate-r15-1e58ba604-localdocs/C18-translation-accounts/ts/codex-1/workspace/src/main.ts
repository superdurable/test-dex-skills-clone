import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AccountFlow } from "./account.js";
import { createController } from "./controller.js";
import { SubmissionFlow } from "./submission.js";
import { TranslationFlow } from "./translation.js";
import { TranslationVendor } from "./vendor.js";

const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
if (!vendorUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "8080");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

const translation = new TranslationFlow(new TranslationVendor(vendorUrl));
const getClient = () => client;
const account = new AccountFlow(getClient, translation);
const submission = new SubmissionFlow(getClient, account, translation);
const registry = new Registry([account, submission, translation]);
const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache", maxBytes: 64 * 1024 * 1024 });
const client: Client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { maxConcurrentTasks: 120, minOpenSlots: 12, reservedRpcTasks: 8, stopDrainTimeoutMs: 2_000 },
});
const controller = createController(client, account, submission, translation);

let shutdown: Promise<void> | undefined;
function stop() {
  shutdown ??= (async () => {
    if (controller.listening) {
      await new Promise<void>((resolve, reject) => controller.close(error => error ? reject(error) : resolve()));
    }
    try {
      await worker.close();
    } finally {
      try { await client.close(); } finally { cache.close(); }
    }
  })();
  return shutdown;
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const listening = once(controller, "listening");
  controller.listen(port, host);
  await listening;
  const address = controller.address();
  console.log(`Translation controller listening on http://${host}:${typeof address === "object" && address ? address.port : port} (PID ${process.pid})`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => stop().catch(error => { console.error(error); process.exitCode = 1; }));
  }
} catch (error) {
  await stop();
  throw error;
}

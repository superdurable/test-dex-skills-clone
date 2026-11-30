import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { PrescriptionReminders } from "./prescription-reminders.js";
import { SmsGateway } from "./sms.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided gateway base URL");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

const flow = new PrescriptionReminders(new SmsGateway(serviceUrl));
const registry = new Registry([flow]);
const cache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
  maxBytes: 64 * 1024 * 1024,
});
const worker = new Worker(registry, cache, { serverAddress });
const client = new Client(registry, cache, { serverAddress });
const controller = createController(client, flow);

async function closeDex(): Promise<void> {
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

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 15_000 });
  controller.listen(port, "127.0.0.1");
  await once(controller, "listening");
} catch (error) {
  await closeDex();
  throw error;
}

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  controller.close(() => {
    closeDex().catch((error: unknown) => {
      console.error("Dex shutdown failed", error);
      process.exitCode = 1;
    });
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
console.log("Reminder controller listening", controller.address());

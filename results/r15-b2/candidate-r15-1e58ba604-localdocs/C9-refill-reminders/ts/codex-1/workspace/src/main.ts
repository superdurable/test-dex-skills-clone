import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { PrescriptionReminderFlow } from "./reminder-flow.js";
import { SmsGateway } from "./sms-gateway.js";

const gatewayBaseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!gatewayBaseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const flow = new PrescriptionReminderFlow(new SmsGateway(gatewayBaseUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/worker-cache",
  maxBytes: 64 * 1024 * 1024,
});
const worker = new Worker(registry, blobCache, { serverAddress });
const client = new Client(registry, blobCache, { serverAddress });
const server = createController(client, flow);

async function close(): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  try {
    await worker.close();
  } finally {
    try {
      await client.close();
    } finally {
      blobCache.close();
    }
  }
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  console.log("Prescription reminder controller listening", server.address());
} catch (error) {
  await close();
  throw error;
}

const shutdown = () => {
  close().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

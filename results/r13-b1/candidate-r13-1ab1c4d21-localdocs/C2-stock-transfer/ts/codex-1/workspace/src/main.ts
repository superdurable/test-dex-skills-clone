import { startApplication } from "./application.js";

const warehouseAddress = process.env.DEX_TEST_SERVICES_URL;
if (!warehouseAddress) throw new Error("DEX_TEST_SERVICES_URL must be set");
const warehouseUrl = new URL(warehouseAddress);
if (!["http:", "https:"].includes(warehouseUrl.protocol)) {
  throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
}
const port = Number(process.env.PORT ?? "0");
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error("PORT must be an integer between 0 and 65535");
}

const app = await startApplication({
  warehouseUrl,
  serverAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
  blobCacheDirectory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
  port,
});
console.log(`Warehouse transfer controller (PID ${process.pid}) listening at ${app.url}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await app.stop();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

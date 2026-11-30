import { startApplication } from "./application.js";

const warehouseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!warehouseUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the warehouse base URL.");
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid controller PORT.");

const app = await startApplication({
  warehouseUrl,
  serverAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
  cacheDirectory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex-transfer-cache",
  port,
});
console.log(`Transfer controller listening on http://127.0.0.1:${port} (PID ${process.pid})`);

async function shutdown(): Promise<void> {
  try {
    await app.close();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

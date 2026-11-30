import type { AddressInfo } from "node:net";
import { startVisaApplication } from "./application.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

const app = await startVisaApplication({
  servicesUrl,
  dexAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
  port: Number(process.env.PORT ?? 3000),
  cacheDirectory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
});

const { port } = app.server.address() as AddressInfo;
console.log(`Visa controller listening at http://127.0.0.1:${port}`);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await app.close();
  } catch (error) {
    console.error("Visa application shutdown failed", error);
    process.exitCode = 1;
  }
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

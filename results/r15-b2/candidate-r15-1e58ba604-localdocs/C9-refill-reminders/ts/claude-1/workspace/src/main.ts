import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "./app.js";
import { Controller, serve } from "./controller.js";

const smsBaseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!smsBaseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const app = await startApp({
  serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  blobDir: process.env.BLOB_DIR ?? mkdtempSync(join(tmpdir(), "rx-blob-")),
  smsBaseUrl,
});
const server = serve(new Controller(app.client, app.flow), Number(process.env.PORT ?? 3000));
const shutdown = () => { server.close(); void app.stop().then(() => process.exit(0)); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

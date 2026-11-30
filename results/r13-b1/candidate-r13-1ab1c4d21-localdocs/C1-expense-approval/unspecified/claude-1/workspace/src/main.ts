import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./app.js";
import { createController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
if (payrollUrl === undefined) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const cacheDir = process.env.BLOB_CACHE_DIR ?? (await mkdtemp(join(tmpdir(), "expense-claims-")));
const app = await startDexApplication(serverAddress, payrollUrl, cacheDir);
const server = createController(app.client, app.flow).listen(port, "127.0.0.1", () => {
  console.log(`expense claims controller on http://127.0.0.1:${port}`);
});

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await app.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

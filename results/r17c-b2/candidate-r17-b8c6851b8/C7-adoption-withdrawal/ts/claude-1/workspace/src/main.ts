import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./app.js";
import { createController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const cacheDir = process.env.BLOB_CACHE_DIR ?? (await mkdtemp(join(tmpdir(), "adoption-blobs-")));

const dex = await startDexApplication(serverAddress, cacheDir);
const server = createController(dex);
server.listen(port, () => console.log(`controller listening on :${port}, Dex at ${serverAddress}`));

async function shutdown() {
  server.close();
  await dex.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

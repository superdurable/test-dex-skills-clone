import { mkdirSync } from "node:fs";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { roomController } from "./controller.js";
import { HotelRoom } from "./room-flow.js";
import { HotelServices } from "./services.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the supplied service base URL");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const host = process.env.ROOM_HTTP_HOST ?? "127.0.0.1";
const port = Number(process.env.ROOM_HTTP_PORT ?? "8080");
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid ROOM_HTTP_PORT");
const store = process.env.ROOM_ATTRIBUTE_STORE ?? "rooms";
const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";

const flow = new HotelRoom(new HotelServices(new URL(serviceUrl)));
const registry = new Registry([flow]);
mkdirSync(cacheDirectory, { recursive: true });
const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 128 * 1024 * 1024 });
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { maxConcurrentTasks: 16, reservedRpcTasks: 4 },
});
const http = roomController(client, flow, store === "off" ? undefined : store);

let shutdown: Promise<void> | undefined;
function stop(): Promise<void> {
  shutdown ??= (async () => {
    http.close();
    http.closeAllConnections();
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  })();
  return shutdown;
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, resolve);
  });
  console.log("Hotel room controller listening", http.address());
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stop().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
} catch (error) {
  await stop();
  throw error;
}

import { createServer } from "node:http";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { RoomController } from "./controller.js";
import { RoomFlow } from "./room-flow.js";
import { RoomServices } from "./services.js";

function serviceUrl(): URL {
  const value = process.env.DEX_TEST_SERVICES_URL;
  if (!value) throw new Error("DEX_TEST_SERVICES_URL is required");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
    throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PORT");
  const flow = new RoomFlow(new RoomServices(serviceUrl()));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR || ".runtime/blob-cache", maxBytes: 64 << 20 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS || "127.0.0.1:8801";
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const controller = new RoomController(client, flow, process.env.ROOM_ATTRIBUTE_STORE);
  const server = createServer((request, response) => {
    void controller.handle(request, response).catch((error: unknown) => {
      console.error("HTTP response failed", error);
      response.destroy();
    });
  });

  async function closeDex() {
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
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await closeDex();
    throw error;
  }

  const address = server.address();
  if (address && typeof address !== "string") {
    console.log(`Room controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      void closeDex().catch((error: unknown) => {
        console.error("Shutdown failed", error);
        process.exitCode = 1;
      });
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

await main();

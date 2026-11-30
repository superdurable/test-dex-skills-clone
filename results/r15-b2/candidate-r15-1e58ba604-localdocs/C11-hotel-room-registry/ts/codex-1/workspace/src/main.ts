import { mkdir } from "node:fs/promises";
import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { RoomController } from "./controller.js";
import { RoomFlow } from "./room-flow.js";
import { HotelServices } from "./services.js";

async function main(): Promise<void> {
  const baseUrl = new URL(process.env.DEX_TEST_SERVICES_URL ?? "");
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL.");
  }
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT.");

  const services = new HotelServices(baseUrl);
  const flow = new RoomFlow(services);
  const registry = new Registry([flow]);
  const directory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";
  await mkdir(directory, { recursive: true });
  const blobCache = openBlobCache({ directory, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, blobCache, {
    serverAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = new RoomController(client, flow);
  const server = controller.createServer();

  async function close(): Promise<void> {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        blobCache.close();
        await services.close();
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Controller listen failed.");
    console.log(`Room controller listening on http://127.0.0.1:${address.port}`);
  } catch (error) {
    await close();
    throw error;
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    close().catch(reportFailure);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function reportFailure(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

main().catch(reportFailure);

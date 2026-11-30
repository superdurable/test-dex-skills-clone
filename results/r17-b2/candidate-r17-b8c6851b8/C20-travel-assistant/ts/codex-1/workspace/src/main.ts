import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TranscriptArchive } from "./archive.js";
import { createController } from "./controller.js";
import { TravelServices } from "./services.js";
import { TravelConversation } from "./travel-flow.js";

async function main(): Promise<void> {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const services = new TravelServices(baseUrl);
  const directory = resolve(process.env.TRAVEL_DATA_DIR ?? ".travel-data");
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
  mkdirSync(directory, { recursive: true });

  const archive = new TranscriptArchive(resolve(directory, "transcript.sqlite"));
  const flow = new TravelConversation(services, archive);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: resolve(directory, "blob-cache"), maxBytes: 256 * 1024 * 1024 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const worker = new Worker(registry, blobCache, {
    serverAddress, pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = createController(client, flow, archive);

  async function close(): Promise<void> {
    if (controller.listening) {
      const stopped = new Promise<void>((resolve, reject) => {
        controller.close((error) => error ? reject(error) : resolve());
      });
      controller.closeAllConnections();
      await stopped;
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        blobCache.close();
        archive.close();
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      controller.once("error", reject);
      controller.listen(port, "127.0.0.1", () => {
        controller.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await close();
    throw error;
  }

  const address = controller.address();
  if (address && typeof address !== "string") {
    console.log(`Travel controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    close().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });

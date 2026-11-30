import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TranscriptArchive } from "./archive.js";
import { TravelController } from "./controller.js";
import { TravelConversation } from "./flow.js";
import { TravelServices } from "./services.js";

async function main(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const services = new TravelServices(new URL(serviceUrl));
  const port = Number(process.env.TRAVEL_PORT ?? 8090);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid TRAVEL_PORT");
  const dataDir = resolve(process.env.TRAVEL_DATA_DIR ?? ".travel-data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const archive = new TranscriptArchive(resolve(dataDir, "transcript.sqlite"));
  const flow = new TravelConversation(services, archive);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: resolve(dataDir, "blob-cache"), maxBytes: 128 * 1024 * 1024 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress, pull: { maxConcurrentTasks: 12, reservedRpcTasks: 2 },
  });

  const controller = new TravelController(client, flow, archive, () => worker.pullRegistrationState().isReady);
  const server = createServer((request, response) => {
    controller.handle(request, response).catch((error: unknown) => {
      console.error(error);
      response.destroy();
    });
  });

  const close = async () => {
    if (server.listening) {
      await new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
        archive.close();
      }
    }
  };

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", fail);
        done();
      });
    });
  } catch (error) {
    await close();
    throw error;
  }

  console.log(JSON.stringify({ address: server.address(), dex: serverAddress, pid: process.pid }));
  let closing = false;
  function shutdown(): void {
    if (closing) return;
    closing = true;
    close().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

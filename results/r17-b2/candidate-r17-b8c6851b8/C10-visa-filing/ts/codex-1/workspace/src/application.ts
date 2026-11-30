import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createVisaController } from "./controller.js";
import { VisaServices } from "./services.js";
import { VisaApplicationFlow, visaTiming } from "./visa-flow.js";

export async function startVisaApplication(
  config: { servicesUrl: string; dexAddress: string; port: number; cacheDirectory: string },
  timing = visaTiming,
) {
  const flow = new VisaApplicationFlow(new VisaServices(config.servicesUrl), timing);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: config.cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const client = new Client(registry, cache, { serverAddress: config.dexAddress });
  const worker = new Worker(registry, cache, {
    serverAddress: config.dexAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2 },
  });
  const server = createVisaController(client, flow, timing);

  async function close(): Promise<void> {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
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
    server.listen(config.port, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }
  return { server, close };
}

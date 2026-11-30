import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { GymController } from "./controller.js";
import { GymFlow } from "./gym-flow.js";

export async function openGymApplication(serverAddress: string, runWorker: boolean) {
  const flow = new GymFlow();
  const registry = new Registry([flow]);
  const cacheRoot = resolve(".local", "cache");
  await mkdir(cacheRoot, { recursive: true });
  const directory = await mkdtemp(join(cacheRoot, "gym-"));
  try {
    const blobCache = openBlobCache({ directory, maxBytes: 64 * 1024 ** 2 });
    let client: Client | undefined;
    let worker: Worker | undefined;

    async function close(): Promise<void> {
      try {
        await worker?.close();
      } finally {
        try {
          await client?.close();
        } finally {
          blobCache.close();
        }
      }
    }

    try {
      client = new Client(registry, blobCache, { serverAddress });
      if (runWorker) {
        worker = new Worker(registry, blobCache, {
          serverAddress, pull: { maxConcurrentTasks: 16 },
        });
        await worker.start();
        await worker.waitPullRegistered({ timeoutMs: 30_000 });
      }
      return {
        controller: new GymController(client, flow),
        async close() {
          try {
            await close();
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

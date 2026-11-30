import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Registry, openBlobCache } from "@superdurable/dex";
import { DigitizationFlow } from "./digitization.js";
import type { BoxServices } from "./services.js";

export const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";

export async function openRuntime(services?: BoxServices) {
  const flow = new DigitizationFlow(services);
  const registry = new Registry([flow]);
  const cacheParent = resolve(".dex-local", "cache");
  mkdirSync(cacheParent, { recursive: true });
  const directory = await mkdtemp(join(cacheParent, "archive-"));
  try {
    const cache = openBlobCache({ directory, maxBytes: 16 * 1024 ** 2 });
    return {
      flow,
      registry,
      cache,
      async close() {
        cache.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openBlobCache, Registry } from "@superdurable/dex";
import { RegionalBudgetRevision } from "./flow.js";
import type { BudgetServices } from "./services.js";

export const serverAddress = process.env.DEX_SERVER_ADDRESS || "127.0.0.1:8801";

export function createDexRuntime(services?: BudgetServices) {
  const flow = new RegionalBudgetRevision(() => {
    if (!services) throw new Error("Budget services are required to execute workflow steps.");
    return services;
  });
  const registry = new Registry([flow]);

  mkdirSync(".dex-cache", { recursive: true });
  const directory = mkdtempSync(join(".dex-cache", "runtime-"));
  const cache = openBlobCache({ directory, maxBytes: 64 * 1024 ** 2 });
  return {
    flow,
    registry,
    cache,
    closeCache() {
      cache.close();
      rmSync(directory, { recursive: true });
    },
  };
}

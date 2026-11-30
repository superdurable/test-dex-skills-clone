import { openBlobCache, Registry } from "@superdurable/dex";
import { RegionalBudgetRound } from "./budget-round.js";
import { BudgetServices } from "./services.js";

export const flowId = "regional-budget-round";
export const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";

export function createRegistry(serviceUrl?: URL) {
  const round = new RegionalBudgetRound(new BudgetServices(serviceUrl));
  return { round, registry: new Registry([round]) };
}

export function openCache(role: "worker" | "controller") {
  return openBlobCache({ directory: `.local/cache-${role}`, maxBytes: 64 * 1024 * 1024 });
}

import { Registry, openBlobCache } from "@superdurable/dex";
import { BudgetRound } from "./budget-round.js";
import type { BudgetServices } from "./services.js";

export function registerBudget(services: BudgetServices): { flow: BudgetRound; registry: Registry } {
  const flow = new BudgetRound(services);
  return { flow, registry: new Registry([flow]) };
}

export function serverAddress(): string {
  return process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
}

export function budgetBlobCache(role: "worker" | "controller") {
  return openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? `.dex/${role}-cache`,
    maxBytes: 64 << 20,
  });
}

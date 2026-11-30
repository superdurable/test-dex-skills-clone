import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "@superdurable/dex";
import { maxDepartments } from "./model.js";
import { budgetBlobCache, registerBudget, serverAddress } from "./registry.js";
import { configuredServices } from "./services.js";

async function main(): Promise<void> {
  const services = configuredServices();
  const { registry } = registerBudget(services);
  const cache = budgetBlobCache("worker");
  const definitionPath = fileURLToPath(new URL("./BudgetRound.json", import.meta.url));

  try {
    const worker = new Worker(registry, cache, {
      serverAddress: serverAddress(),
      pull: { maxConcurrentTasks: maxDepartments + 1, minOpenSlots: 4, reservedRpcTasks: 0 },
      flowDefinitionPaths: existsSync(definitionPath) ? [definitionPath] : [],
    });
    let stop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
      console.error(`Budget worker ready at ${serverAddress()}`);
      await stopped;
    } finally {
      await worker.close();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } finally {
    cache.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

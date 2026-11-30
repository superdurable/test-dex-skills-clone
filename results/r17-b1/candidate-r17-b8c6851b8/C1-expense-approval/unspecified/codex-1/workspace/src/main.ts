import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { requiredText } from "./claims.js";
import { createController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-flow.js";
import { Payroll } from "./payroll.js";

async function main() {
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const financeDirector = requiredText(process.env.FINANCE_DIRECTOR ?? "finance-director", "FINANCE_DIRECTOR");
  const payroll = new Payroll(requiredText(process.env.DEX_TEST_SERVICES_URL, "DEX_TEST_SERVICES_URL", 2_048));
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT must be an integer from 0 to 65535");
  }

  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache", maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 8, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const controller = createController(client, flow, financeDirector);

  async function shutdown() {
    try {
      await new Promise<void>((resolve) => controller.close(() => resolve()));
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
    const listening = once(controller, "listening");
    controller.listen(port, "127.0.0.1");
    await listening;
  } catch (error) {
    await shutdown();
    throw error;
  }

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    shutdown().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const address = controller.address();
  if (address && typeof address !== "string") {
    console.log(`Expense claims listening at http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

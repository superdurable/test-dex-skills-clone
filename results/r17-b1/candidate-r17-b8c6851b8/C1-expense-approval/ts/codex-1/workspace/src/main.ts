import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { requireText } from "./claim.js";
import { ExpenseClaimsController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim.js";
import { createHttpServer } from "./http.js";
import { Payroll } from "./payroll.js";

async function main(): Promise<void> {
  const payroll = new Payroll(requireText(process.env.DEX_TEST_SERVICES_URL, "DEX_TEST_SERVICES_URL", 4096));
  const financeDirector = requireText(process.env.FINANCE_DIRECTOR_ID ?? "finance-director", "FINANCE_DIRECTOR_ID");
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }

  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache", maxBytes: 64 << 20 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  const server = createHttpServer(new ExpenseClaimsController(client, flow, financeDirector));

  async function closeDex() {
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
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await closeDex();
    throw error;
  }

  const address = server.address();
  console.log(`Expense claims controller listening at ${JSON.stringify(address)} (PID ${process.pid})`);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close((error) => {
      if (error) console.error("HTTP shutdown failed", error);
      closeDex().catch((failure: unknown) => {
        console.error("Dex shutdown failed", failure);
        process.exitCode = 1;
      });
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

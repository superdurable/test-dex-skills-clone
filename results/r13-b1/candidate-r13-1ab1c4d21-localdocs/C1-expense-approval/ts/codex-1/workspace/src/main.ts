import { mkdirSync } from "node:fs";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { createController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { Payroll } from "./payroll.js";

async function main(): Promise<void> {
  const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535");
  }

  const flow = new ExpenseClaimFlow(new Payroll(payrollUrl));
  const registry = new Registry([flow]);
  const directory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";
  mkdirSync(directory, { recursive: true });
  const blobCache = openBlobCache({ directory, maxBytes: 128 * 1024 * 1024 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  const server = createController(client, flow);

  async function stop(): Promise<void> {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          blobCache.close();
        }
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }

  const address = server.address();
  console.log(`Expense controller listening at http://127.0.0.1:${typeof address === "object" ? address?.port : port}`);

  let shuttingDown = false;
  function shutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    stop().catch((error: unknown) => {
      console.error("Shutdown failed", error);
      process.exitCode = 1;
    });
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

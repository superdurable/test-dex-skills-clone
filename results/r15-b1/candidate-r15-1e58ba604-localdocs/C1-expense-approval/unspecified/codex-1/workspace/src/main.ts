import { createServer } from "node:http";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createClaimController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { Payroll } from "./payroll.js";

async function main(): Promise<void> {
  const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const financeDirector = process.env.FINANCE_DIRECTOR_ID ?? "finance-director";
  if (!financeDirector.trim() || financeDirector.length > 128) {
    throw new Error("FINANCE_DIRECTOR_ID must be a nonempty identifier of at most 128 characters");
  }
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

  const flow = new ExpenseClaimFlow(new Payroll(payrollUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache", maxBytes: 128 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  const controller = createClaimController(client, flow, financeDirector);
  const server = createServer((request, response) => {
    controller(request, response).catch((error: unknown) => {
      console.error(error);
      response.destroy();
    });
  });

  const signal = AbortSignal.any([
    signalAsAbort("SIGTERM"),
    signalAsAbort("SIGINT"),
  ]);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing controller address");
    console.log(`Expense claims controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  }
}

function signalAsAbort(name: NodeJS.Signals): AbortSignal {
  const controller = new AbortController();
  process.once(name, () => controller.abort());
  return controller.signal;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

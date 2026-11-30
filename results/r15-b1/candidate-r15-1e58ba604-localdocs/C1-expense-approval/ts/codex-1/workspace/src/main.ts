import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { createController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim.js";
import { Payroll } from "./payroll.js";

const payrollBaseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollBaseUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services base URL");

const financeDirector = process.env.FINANCE_DIRECTOR_ID?.trim() || "finance-director";
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error("PORT must be an integer from 0 to 65535");
}

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const flow = new ExpenseClaimFlow(new Payroll(payrollBaseUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex-cache",
  maxBytes: 64 * 1024 * 1024,
});
const worker = new Worker(registry, blobCache, { serverAddress });
const client = new Client(registry, blobCache, { serverAddress });
const server = createController(client, flow, financeDirector);

async function stop(): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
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
  const address = server.address();
  if (address && typeof address !== "string") {
    console.log(`Expense claims controller at http://127.0.0.1:${address.port}`);
  }
} catch (error) {
  try {
    await stop();
  } finally {
    throw error;
  }
}

function shutdown(): void {
  void stop().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

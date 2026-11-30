import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim.js";
import { Payroll } from "./payroll.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services base URL");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? "8080");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

const flow = new ExpenseClaimFlow(new Payroll(servicesUrl));
const registry = new Registry([flow]);
const cache = openBlobCache({
  directory: resolve(process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache"),
  maxBytes: 64 * 1024 * 1024,
});
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: {
    appWorkerID: `expense-claims-${randomUUID()}`,
    maxConcurrentTasks: 16,
    minOpenSlots: 4,
    reservedRpcTasks: 2,
  },
});
const server = createController(client, flow);

async function closeDex(): Promise<void> {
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
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
} catch (error) {
  await closeDex();
  throw error;
}

const address = server.address();
if (address && typeof address === "object") {
  console.log(`Expense claims controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
}

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  server.close((error) => {
    if (error) {
      console.error(error);
      process.exitCode = 1;
    }
    closeDex().catch((failure: unknown) => {
      console.error(failure);
      process.exitCode = 1;
    });
  });
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

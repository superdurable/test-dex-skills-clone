import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { OutcomeArchive } from "./archive.js";
import { PurchaseOrderController } from "./controller.js";
import { FulfilmentService } from "./fulfilment.js";
import { createControllerServer } from "./http.js";
import { PurchaseOrderFlow } from "./purchase-order-flow.js";

async function main(): Promise<void> {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PORT");

  const data = resolve(process.env.PURCHASE_ORDER_DATA_DIR ?? ".purchase-orders");
  mkdirSync(data, { recursive: true });
  const service = new FulfilmentService(baseUrl);
  const archive = new OutcomeArchive(join(data, "outcomes.sqlite"));
  const flow = new PurchaseOrderFlow(service, archive);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: join(data, "blob-cache"), maxBytes: 64 << 20 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  const server = createControllerServer(new PurchaseOrderController(client, flow, archive));

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
          archive.close();
        }
      }
    })();
    return stopping;
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing controller address");
    console.log(`Purchase order controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  } catch (error) {
    await stop();
    throw error;
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stop().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

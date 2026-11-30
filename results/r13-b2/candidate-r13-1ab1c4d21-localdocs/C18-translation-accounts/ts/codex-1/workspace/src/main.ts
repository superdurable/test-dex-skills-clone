import { once } from "node:events";
import { Client, InitialAttribute, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { accountState, emptyAccount, VendorAccountFlow } from "./account.js";
import { createController } from "./controller.js";
import { accounts } from "./domain.js";
import { stopRequested, TranslationJobFlow } from "./translation.js";
import { Vendor } from "./vendor.js";

async function main(): Promise<void> {
  const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!vendorUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 8080);
  const account = new VendorAccountFlow();
  const translation = new TranslationJobFlow(
    (): Client => client,
    account,
    new Vendor(vendorUrl),
    async (flowId): Promise<boolean | undefined> => {
      const [stopped] = await client.getAttributes(flowId, stopRequested);
      return stopped;
    },
  );
  const registry = new Registry([account, translation]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 128 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 128, minOpenSlots: 12, reservedRpcTasks: 8, stopDrainTimeoutMs: 3_000 },
  });
  const controller = createController(client, account, translation);

  async function shutdown(): Promise<void> {
    if (controller.listening) {
      await new Promise<void>((resolve, reject) => controller.close(error => error ? reject(error) : resolve()));
    }
    await worker.close();
    await client.close();
    cache.close();
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await Promise.all(accounts.map(id => client.startFlow(account, id, undefined, {
      requestId: "initialize-" + id,
      ignoreAlreadyStarted: true,
      attributes: [InitialAttribute.of(accountState, emptyAccount)],
    })));
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
    const address = controller.address();
    if (address && typeof address === "object") console.log("Translation controller on http://127.0.0.1:" + address.port);
  } catch (error) {
    await shutdown();
    throw error;
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

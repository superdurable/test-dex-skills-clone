import { resolve } from "node:path";
import { once } from "node:events";
import {
  Client, InitialAttribute, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { VendorAccount, initialIntake, intake } from "./account.js";
import { TranslationController, httpController } from "./controller.js";
import { ACCOUNTS, accountFlowId } from "./model.js";
import { TranslationSubmission } from "./submission.js";
import { DocumentTranslation, TranslationVendor } from "./translation.js";

async function main() {
  const vendorUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!vendorUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided translation vendor base URL");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

  const translation = new DocumentTranslation(new TranslationVendor(vendorUrl));
  const getClient = (): Client => client;
  const account = new VendorAccount(getClient, translation);
  const submission = new TranslationSubmission(getClient, account);
  const registry = new Registry([translation, account, submission]);
  const cache = openBlobCache({
    directory: resolve(process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache"),
    maxBytes: 256 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 128, minOpenSlots: 12, reservedRpcTasks: 4, stopDrainTimeoutMs: 2_000 },
  });
  const server = httpController(new TranslationController(client, account, submission, translation));

  async function close() {
    try {
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    } finally {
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
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await Promise.all(ACCOUNTS.map((number) => {
      const id = accountFlowId(number);
      return client.startFlow(account, id, undefined, {
        requestId: id,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(intake, initialIntake())],
      });
    }));
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await close();
    throw error;
  }

  const addr = server.address();
  console.log(`Translation controller listening on http://127.0.0.1:${addr && typeof addr !== "string" ? addr.port : port}`);
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    close().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

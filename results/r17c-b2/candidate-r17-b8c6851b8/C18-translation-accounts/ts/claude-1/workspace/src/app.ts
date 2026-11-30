import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AccountFlow } from "./account-flow.js";
import { SubmissionFlow } from "./submission-flow.js";
import { TranslationFlow } from "./translation-flow.js";

export interface App {
  readonly client: Client;
  readonly flows: { readonly account: AccountFlow; readonly submission: SubmissionFlow; readonly translation: TranslationFlow };
  stop(): Promise<void>;
}

/** Wires one Registry, BlobCache, Worker and Client for this process and starts the Worker. */
export async function startApp(options: { serverAddress: string; vendorUrl: string; blobCacheDirectory?: string }): Promise<App> {
  let client: Client | undefined;
  const getClient = () => {
    if (!client) throw new Error("Client not ready");
    return client;
  };
  const translation = new TranslationFlow(options.vendorUrl);
  const account: AccountFlow = new AccountFlow(getClient, () => translation);
  const submission = new SubmissionFlow(getClient, () => account);
  const registry = new Registry([translation, account, submission]);
  const directory = options.blobCacheDirectory ?? (await mkdtemp(join(tmpdir(), "translation-blobs-")));
  const blobCache = openBlobCache({ directory, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
  return {
    client,
    flows: { account, submission, translation },
    async stop() {
      await worker.close();
      await client!.close();
      blobCache.close();
    },
  };
}

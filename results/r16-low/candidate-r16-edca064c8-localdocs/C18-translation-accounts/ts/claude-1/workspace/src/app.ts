import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AccountFlow } from "./account-flow.js";
import { MAX_RUNNING_PER_ACCOUNT, type Services } from "./domain.js";
import { SubmissionFlow } from "./submission-flow.js";
import { TranslationFlow } from "./translation-flow.js";

export async function startApplication(options: { serverAddress: string; vendorUrl: string; blobDirectory: string }) {
  let client: Client | undefined;
  let submissionFlow!: SubmissionFlow;
  let accountFlow!: AccountFlow;
  let translationFlow!: TranslationFlow;
  const services: Services = {
    client: () => client!,
    submissionFlow: () => submissionFlow,
    accountFlow: () => accountFlow,
    translationFlow: () => translationFlow,
  };
  submissionFlow = new SubmissionFlow(services);
  accountFlow = new AccountFlow(services);
  translationFlow = new TranslationFlow(options.vendorUrl);

  const registry = new Registry([submissionFlow, accountFlow, translationFlow]);
  const blobCache = openBlobCache({ directory: options.blobDirectory, maxBytes: 256 << 20 });
  // Every running translation holds one Worker slot for the whole vendor call (up to hours).
  const worker = new Worker(registry, blobCache, {
    serverAddress: options.serverAddress,
    pull: { maxConcurrentTasks: Number(process.env.WORKER_SLOTS ?? 4 * MAX_RUNNING_PER_ACCOUNT + 60) },
  });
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
    client, submissionFlow, accountFlow, translationFlow,
    async stop(): Promise<void> {
      await worker.close();
      await client!.close();
      blobCache.close();
    },
  };
}

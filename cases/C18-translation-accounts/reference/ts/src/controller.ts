/** A minimal controller: submit documents, close an account's intake, and read each account's load. */

import { randomUUID } from "node:crypto";

import {
  Client,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  Registry,
  Worker,
  openBlobCache,
} from "@superdurable/dex";

import { DexClientHolder } from "./dex-client-holder.js";
import { SubmitDocumentFlow } from "./submit-document-flow.js";
import { TranslateDocumentFlow } from "./translate-document-flow.js";
import { VENDOR_ACCOUNT_FLOW_IDS, type TranslationDocument, type VendorAccountLoad } from "./translation-document.js";
import { VendorAccountFlow } from "./vendor-account-flow.js";

export interface DocumentSubmissionRequest {
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

export class TranslationController {
  public constructor(
    private readonly client: Client,
    private readonly vendorAccountFlow: VendorAccountFlow,
    private readonly submitDocumentFlow: SubmitDocumentFlow,
  ) {}

  /** Returns the submission number at once; the submission Flow offers the document durably. */
  public async submitDocument(request: DocumentSubmissionRequest): Promise<string> {
    const submissionNumber = `submission-${randomUUID()}`;
    const document: TranslationDocument = { submissionNumber, ...request };
    await this.client.startFlow(this.submitDocumentFlow, submissionNumber, document);
    return submissionNumber;
  }

  /** Closes the account's current intake; the next document sent to it opens a new run. */
  public async closeAccountIntake(accountFlowId: string): Promise<void> {
    await this.client.invokeRPC(this.vendorAccountFlow.closeIntake, accountFlowId);
  }

  /** Reads waiting and in-progress counts for every account; an account never opened reads as empty. */
  public async describeAccounts(): Promise<Record<string, VendorAccountLoad>> {
    const loads: Record<string, VendorAccountLoad> = {};
    for (const accountFlowId of VENDOR_ACCOUNT_FLOW_IDS) {
      try {
        loads[accountFlowId] = await this.client.invokeRPC(this.vendorAccountFlow.describeAccountLoad, accountFlowId);
      } catch (error) {
        if (!(error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError)) {
          throw error;
        }
        loads[accountFlowId] = { waitingDocuments: 0, translationsInProgress: 0, intakeClosed: false };
      }
    }
    return loads;
  }
}

export async function startTranslationApplication(serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801") {
  const clientHolder = new DexClientHolder();
  const translateDocumentFlow = new TranslateDocumentFlow();
  const vendorAccountFlow = new VendorAccountFlow(clientHolder, translateDocumentFlow);
  const submitDocumentFlow = new SubmitDocumentFlow(clientHolder, vendorAccountFlow);
  const registry = new Registry([translateDocumentFlow, vendorAccountFlow, submitDocumentFlow]);
  const blobCache = openBlobCache({ directory: ".dex-blob-cache/translation-accounts", maxBytes: 1 << 28 });
  // Bind the Client before the Worker takes tasks, so no Step sees an empty holder.
  const client = new Client(registry, blobCache, { serverAddress });
  clientHolder.bind(client, submitDocumentFlow);
  const worker = new Worker(registry, blobCache, { serverAddress });
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  return {
    controller: new TranslationController(client, vendorAccountFlow, submitDocumentFlow),
    worker,
    client,
    blobCache,
  };
}

/** Walks through every user action once. */
export async function runTranslationDemo(): Promise<void> {
  const { controller, worker, client, blobCache } = await startTranslationApplication();
  try {
    const submissionNumber = await controller.submitDocument({
      customerId: "customer-17",
      documentName: "contract.docx",
      targetLanguage: "de",
    });
    console.log("submission number", submissionNumber);
    console.log("account loads", await controller.describeAccounts());
    await controller.closeAccountIntake("vendor-account-0");
    console.log("account loads after close", await controller.describeAccounts());
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
  }
}

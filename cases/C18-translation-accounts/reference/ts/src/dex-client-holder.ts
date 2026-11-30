/**
 * Gives Steps what exists only after the Registry is built: the process Client, and the
 * SubmitDocumentFlow that VendorAccountFlow needs while SubmitDocumentFlow needs VendorAccountFlow.
 */

import type { Client } from "@superdurable/dex";

import type { SubmitDocumentFlow } from "./submit-document-flow.js";

export class DexClientHolder {
  private client: Client | undefined;
  private submitDocumentFlow: SubmitDocumentFlow | undefined;

  /** Called once by bootstrap, right after the Client is constructed. */
  public bind(client: Client, submitDocumentFlow: SubmitDocumentFlow): void {
    this.client = client;
    this.submitDocumentFlow = submitDocumentFlow;
  }

  public getClient(): Client {
    if (this.client === undefined) {
      throw new Error("the Dex Client is not bound yet");
    }
    return this.client;
  }

  public getSubmitDocumentFlow(): SubmitDocumentFlow {
    if (this.submitDocumentFlow === undefined) {
      throw new Error("the SubmitDocumentFlow is not bound yet");
    }
    return this.submitDocumentFlow;
  }
}

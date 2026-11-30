import type { Client } from "@superdurable/dex";
import type { TranslationFlow } from "./translation-flow.js";
import type { VendorAccountFlow } from "./vendor-account-flow.js";

/**
 * Holds the process-wide Client and Flow instances. It is filled after bootstrap, because the
 * Flows need the Client and the Client needs the registered Flows.
 */
export class DexRuntime {
  private clientValue: Client | undefined;
  private translationFlowValue: TranslationFlow | undefined;
  private accountFlowValue: VendorAccountFlow | undefined;

  public set(client: Client, translationFlow: TranslationFlow, accountFlow: VendorAccountFlow): void {
    this.clientValue = client;
    this.translationFlowValue = translationFlow;
    this.accountFlowValue = accountFlow;
  }

  public get client(): Client {
    if (!this.clientValue) throw new Error("Dex runtime is not started");
    return this.clientValue;
  }
  public get translationFlow(): TranslationFlow {
    if (!this.translationFlowValue) throw new Error("Dex runtime is not started");
    return this.translationFlowValue;
  }
  public get accountFlow(): VendorAccountFlow {
    if (!this.accountFlowValue) throw new Error("Dex runtime is not started");
    return this.accountFlowValue;
  }
}

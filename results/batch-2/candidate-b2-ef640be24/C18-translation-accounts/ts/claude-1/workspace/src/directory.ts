import { FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, type Client } from "@superdurable/dex";
import type { TranslationJobFlow } from "./translation-job-flow.js";
import { accountIntake, type VendorAccountFlow } from "./vendor-account-flow.js";

/** Holds the Client and the registered Flow instances once bootstrap has built them. */
export class Directory {
  private resolved?: { client: Client; accountFlow: VendorAccountFlow; jobFlow: TranslationJobFlow };

  public set(client: Client, accountFlow: VendorAccountFlow, jobFlow: TranslationJobFlow): void {
    this.resolved = { client, accountFlow, jobFlow };
  }

  private get(): { client: Client; accountFlow: VendorAccountFlow; jobFlow: TranslationJobFlow } {
    if (this.resolved === undefined) throw new Error("Directory is not initialised");
    return this.resolved;
  }

  public get client(): Client { return this.get().client; }
  public get accountFlow(): VendorAccountFlow { return this.get().accountFlow; }
  public get jobFlow(): TranslationJobFlow { return this.get().jobFlow; }
}

/**
 * Opens an account: starts its Flow when no run is active. Closing an account completes its run,
 * so a later start with the same Flow ID is a new run. A running account is left as it is.
 */
export async function openAccount(directory: Directory, accountFlowId: string): Promise<void> {
  try {
    await directory.client.startFlow(directory.accountFlow, accountFlowId, accountFlowId, {
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      // Written with the start, so an offer right after the start already finds the intake open.
      attributes: [InitialAttribute.of(accountIntake, "open")],
    });
  } catch (error: unknown) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error;
  }
}

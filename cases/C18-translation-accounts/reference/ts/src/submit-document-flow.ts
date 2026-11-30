/**
 * SubmitDocumentFlow: one short run per submission (its Flow ID is the submission number). It
 * offers the document to the customer's account and retries durably until the account accepts it.
 */

import {
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  StepList,
  gracefulComplete,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { DexClientHolder } from "./dex-client-holder.js";
import { chooseVendorAccountFlowId, translationDocumentCodec, type TranslationDocument } from "./translation-document.js";
import type { VendorAccountFlow } from "./vendor-account-flow.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Offer the document to its customer's account, opening the account when it is not running."
class OfferToAccount implements Step<TranslationDocument> {
  public readonly inputCodec = translationDocumentCodec;

  public constructor(
    private readonly clientHolder: DexClientHolder,
    private readonly vendorAccountFlow: VendorAccountFlow,
  ) {}

  public getStepType(): string {
    return "OfferToAccount";
  }

  public getStepOptions(): StepOptions {
    // A refusal is an error, so Dex backs off and offers again, across Worker restarts.
    return {
      executeRetry: {
        initialIntervalMs: 30_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 15 * 60_000,
        maximumAttempts: 0,
        totalDurationMs: 365 * DAY_MS,
      },
    };
  }

  public async execute(_context: Context, document: TranslationDocument): Promise<StepDecision> {
    const client = this.clientHolder.getClient();
    const accountFlowId = chooseVendorAccountFlowId(document.customerId);
    let accepted: boolean;
    try {
      accepted = await client.invokeRPC(this.vendorAccountFlow.offerDocument, accountFlowId, document);
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError)) {
        throw error;
      }
      // The account is closed: open a new run with this document as its first waiting document.
      // A lost start race throws FlowAlreadyStartedError, and the retry reaches the RPC.
      await client.startFlow(this.vendorAccountFlow, accountFlowId, document, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      });
      accepted = true;
    }
    if (!accepted) {
      throw new Error(`account ${accountFlowId} refused the document; it is offered again later`);
    }
    return gracefulComplete(accountFlowId);
  }
}

export class SubmitDocumentFlow implements Flow<TranslationDocument> {
  private readonly offerToAccount: OfferToAccount;

  public constructor(clientHolder: DexClientHolder, vendorAccountFlow: VendorAccountFlow) {
    this.offerToAccount = new OfferToAccount(clientHolder, vendorAccountFlow);
  }

  public getFlowType(): string {
    return "SubmitDocumentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.offerToAccount);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}

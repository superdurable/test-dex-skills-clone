/** TranslateDocumentFlow: one tracked translation job, addressed by its own translation number. */

import {
  StepList,
  gracefulComplete,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import { translationDocumentCodec, type TranslatedDocument, type TranslationDocument } from "./translation-document.js";
import { translateWithVendor } from "./vendor-service.js";

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Send the document to the vendor and complete with the vendor job."
class TranslateWithVendor implements Step<TranslationDocument> {
  public readonly inputCodec = translationDocumentCodec;

  public getStepType(): string {
    return "TranslateWithVendor";
  }

  public async execute(context: Context, document: TranslationDocument): Promise<StepDecision> {
    // The submission number is the vendor idempotency key: a retry, a repeated offer, or a restarted
    // child with the same Flow ID never sends one document twice or another document under its key.
    const job = await translateWithVendor(document, document.submissionNumber);
    const result: TranslatedDocument = { submissionNumber: document.submissionNumber, vendorJobId: job.vendorJobId };
    return gracefulComplete(result);
  }
}

export class TranslateDocumentFlow implements Flow<TranslationDocument> {
  private readonly translateWithVendor = new TranslateWithVendor();

  public getFlowType(): string {
    return "TranslateDocumentFlow";
  }

  public getSteps() {
    return StepList.startStep(this.translateWithVendor);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}

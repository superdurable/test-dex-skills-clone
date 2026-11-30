import {
  StepList, forceFail, gracefulComplete,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { documentCodec, trAttemptAttr, trStatusAttr, trVendorJobAttr, type Document } from "./model.js";
import { VendorError, translate } from "./vendor.js";

const HOUR = 3_600_000;

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Calls the vendor once per document with a stable reference and records the vendor job."
class Translate implements Step<Document> {
  public readonly inputCodec = documentCodec;

  public constructor(private readonly vendorBaseUrl: string) {}

  public getStepType(): string {
    return "Translate";
  }

  public getStepOptions(): StepOptions {
    return {
      // The vendor answers within 6 hours; the call is silent that long, so no heartbeat is sent.
      executeMethodTimeoutMs: 7 * HOUR,
      heartbeatTimeoutMs: 7 * HOUR,
      executeRetry: { totalDurationMs: 14 * 24 * HOUR },
    };
  }

  public async execute(context: AsyncContext, doc: Document): Promise<StepDecision> {
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(6.5 * HOUR)]);
    try {
      const result = await translate(
        this.vendorBaseUrl,
        {
          // Same across retries, overlapping attempts and time travel; a new key per operator retry.
          idempotency_key: `${doc.translationNumber}:${doc.attempt}`,
          account: doc.account,
          submission_number: doc.submissionNumber,
          customer_id: doc.customerId,
          document_name: doc.documentName,
          target_language: doc.targetLanguage,
        },
        signal,
      );
      trVendorJobAttr.set(context, result.vendor_job_id);
      trStatusAttr.set(context, "translated");
      return gracefulComplete({ vendorJobId: result.vendor_job_id });
    } catch (error) {
      if (error instanceof VendorError && error.permanent) {
        trStatusAttr.set(context, "failed");
        return forceFail(error.message);
      }
      throw error; // retried by Dex with backoff; the vendor treats repeats of the key as one translation
    }
  }
}

/** One translation job. Flow ID = translation number, so operators look it up, retry it and stop it by that number. */
export class TranslationFlow implements Flow<Document> {
  private readonly translateStep: Translate;

  public constructor(vendorBaseUrl: string) {
    this.translateStep = new Translate(vendorBaseUrl);
  }

  public getFlowType(): string {
    return "TranslationFlow";
  }

  public getSteps(): StepList<Document> {
    return StepList.startStep(this.translateStep);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [trStatusAttr, trVendorJobAttr, trAttemptAttr] };
  }
}

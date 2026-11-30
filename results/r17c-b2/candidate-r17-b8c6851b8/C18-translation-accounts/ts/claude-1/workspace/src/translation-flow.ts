import {
  Attribute, StepList, forceFail, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { requestCodec, type TranslationRequest } from "./common.js";
import { VendorRejectedError, translateAtVendor } from "./vendor.js";

export const translationRequest = new Attribute("request", requestCodec);
export const translationStatus = new Attribute("status", stringCodec);
export const vendorJobId = new Attribute("vendor-job-id", stringCodec);
export const translationError = new Attribute("error", stringCodec);

const HOUR = 3_600_000;
// The vendor answers within 6 hours; leave room for the answer to arrive.
const VENDOR_CALL_LIMIT_MS = 6 * HOUR + HOUR / 2;

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Calls the vendor service once; the vendor deduplicates repeats by the translation number."
class Translate implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;

  public constructor(private readonly vendorUrl: string) {}

  public getStepType(): string {
    return "Translate";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: VENDOR_CALL_LIMIT_MS + HOUR / 2,
      // The vendor call is silent for hours, so the heartbeat deadline covers the whole call.
      heartbeatTimeoutMs: VENDOR_CALL_LIMIT_MS + HOUR / 2,
      executeRetry: { initialIntervalMs: 30_000, maximumIntervalMs: 600_000, totalDurationMs: 7 * 24 * HOUR },
    };
  }

  public async execute(context: AsyncContext, request: TranslationRequest): Promise<StepDecision> {
    translationRequest.set(context, request);
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(VENDOR_CALL_LIMIT_MS)]);
    try {
      const result = await translateAtVendor(
        this.vendorUrl,
        {
          // Business-derived and the same for every retry, overlapping attempt and operator retry.
          idempotency_key: request.number,
          account: request.account,
          submission_number: request.number,
          customer_id: request.customerId,
          document_name: request.documentName,
          target_language: request.targetLanguage,
        },
        signal,
      );
      translationStatus.set(context, "translated");
      vendorJobId.set(context, result.vendor_job_id);
      return gracefulComplete(result.vendor_job_id);
    } catch (error: unknown) {
      if (error instanceof VendorRejectedError) {
        translationStatus.set(context, "rejected");
        translationError.set(context, error.message);
        return forceFail(error.message);
      }
      throw error; // network error, 5xx, or timeout: Dex retries
    }
  }
}

/** One document's translation. Its Flow ID is the translation number operators use. */
export class TranslationFlow implements Flow<TranslationRequest> {
  private readonly translate: Translate;

  public constructor(vendorUrl: string) {
    this.translate = new Translate(vendorUrl);
  }

  public getFlowType(): string {
    return "TranslationFlow";
  }

  public getSteps(): StepList<TranslationRequest> {
    return StepList.startStep(this.translate);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [translationRequest, translationStatus, vendorJobId, translationError] };
  }
}

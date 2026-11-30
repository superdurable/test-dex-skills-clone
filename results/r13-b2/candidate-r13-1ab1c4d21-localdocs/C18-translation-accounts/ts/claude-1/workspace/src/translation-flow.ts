import {
  Attribute, forceFail, gracefulComplete, jsonCodec, stringCodec, StepList,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { type TranslationRequest, vendorAccountName, accountIndexForCustomer } from "./model.js";

const HOUR = 3_600_000;

export const translationStatus = new Attribute("translation-status", stringCodec);
export const translationVendorJob = new Attribute("translation-vendor-job", stringCodec);
export const translationRequestAttr = new Attribute("translation-request", jsonCodec<TranslationRequest>());

const requestCodec = jsonCodec<TranslationRequest>();

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Calls the vendor service once per document with a stable reference and waits up to 6 hours."
class Translate implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;

  public constructor(private readonly vendorUrl: () => string) {}

  public getStepType(): string {
    return "Translate";
  }

  public getStepOptions(): StepOptions {
    return {
      // Vendor answers within 6 hours; stay silent-safe for 7.
      executeMethodTimeoutMs: 7 * HOUR,
      heartbeatTimeoutMs: 7 * HOUR,
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 300_000, totalDurationMs: 72 * HOUR },
    };
  }

  public async execute(context: AsyncContext, request: TranslationRequest): Promise<StepDecision> {
    translationStatus.set(context, "translating");
    const response = await fetch(`${this.vendorUrl()}/vendor/translations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        // Same reference for every retry/overlapping attempt: the vendor treats repeats as one translation.
        idempotency_key: `translation-${request.number}`,
        account: vendorAccountName(accountIndexForCustomer(request.customerId)),
        submission_number: request.number,
        customer_id: request.customerId,
        document_name: request.documentName,
        target_language: request.targetLanguage,
      }),
      signal: context.cancellationSignal,
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      const text = await response.text();
      translationStatus.set(context, "rejected");
      return forceFail(`vendor rejected translation: ${response.status} ${text}`);
    }
    if (!response.ok) {
      throw new Error(`vendor error ${response.status}`); // retried by Dex
    }
    const body = (await response.json()) as { vendor_job_id: string };
    translationVendorJob.set(context, body.vendor_job_id);
    translationStatus.set(context, "translated");
    return gracefulComplete(body.vendor_job_id);
  }
}

/** One translation of one document. Flow ID = translation number. */
export class TranslationFlow implements Flow<TranslationRequest> {
  private readonly translate: Translate;

  public constructor(vendorUrl: () => string) {
    this.translate = new Translate(vendorUrl);
  }

  public getFlowType(): string {
    return "TranslationFlow";
  }

  public getSteps(): StepList<TranslationRequest> {
    return StepList.startStep(this.translate);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [translationStatus, translationVendorJob, translationRequestAttr] };
  }
}

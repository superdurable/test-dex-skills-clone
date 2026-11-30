import {
  Attribute, StepList, gracefulComplete, stringCodec,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { requestCodec, type TranslationRequest } from "./domain.js";

export const translationVendorJobId = new Attribute("vendor-job-id", stringCodec);
export const translationState = new Attribute("translation-state", stringCodec);

const HOUR = 3_600_000;

interface VendorResult { vendor_job_id: string; status: string }

/** Calls the vendor once; the translation number is the vendor idempotency key, so repeats are one translation. */
class CallVendor implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public constructor(private readonly vendorUrl: string) {}

  public getStepType(): string { return "CallVendor"; }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 8 * HOUR,   // vendor answers within 6 h
      heartbeatTimeoutMs: 8 * HOUR,       // the call is silent while waiting for the vendor
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 5 * 60_000, totalDurationMs: 7 * 24 * HOUR },
    };
  }

  public async execute(context: AsyncContext, request: TranslationRequest): Promise<StepDecision> {
    translationState.set(context, "translating");
    const response = await fetch(`${this.vendorUrl}/vendor/translations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        idempotency_key: `translation-${request.submissionNumber}`,
        account: request.account,
        submission_number: request.submissionNumber,
        customer_id: request.customerId,
        document_name: request.documentName,
        target_language: request.targetLanguage,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(7 * HOUR)]),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`vendor returned ${response.status}: ${text.slice(0, 500)}`);
    const body = JSON.parse(text) as VendorResult;
    translationVendorJobId.set(context, body.vendor_job_id);
    translationState.set(context, "translated");
    return gracefulComplete(body.vendor_job_id);
  }
}

/** One customer document being translated. Flow ID = translation number (`T-<id>`). */
export class TranslationFlow implements Flow<TranslationRequest> {
  private readonly callVendor: CallVendor;
  public constructor(vendorUrl: string) { this.callVendor = new CallVendor(vendorUrl); }

  public getFlowType(): string { return "TranslationFlow"; }
  public getSteps(): StepList<TranslationRequest> { return StepList.startStep(this.callVendor); }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [translationState, translationVendorJobId] }; }
}

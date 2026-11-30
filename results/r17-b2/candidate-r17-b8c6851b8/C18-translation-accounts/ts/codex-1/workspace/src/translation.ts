import {
  Attribute, ExecuteFailure, StepList, Timer, Wait, booleanCodec,
  forceComplete, forceFail, goTo, jsonCodec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { request } from "undici";
import { VENDOR_WINDOW_MS, type Ticket } from "./model.js";

interface VendorResult {
  vendor_job_id: string;
  submission_number: string;
  target_language: string;
  status: "translated";
}

type VendorOutcome = { result: VendorResult } | { error: string };
type TranslationOutcome = VendorOutcome | { stopped: true };

export const translationTicket = new Attribute("ticket", jsonCodec<Ticket>());
export const translationOutcome = new Attribute("outcome", jsonCodec<TranslationOutcome>());
export const stopRequested = new Attribute("stopRequested", booleanCodec).writesRequireLock();

const CALL_TIMEOUT_MS = VENDOR_WINDOW_MS + 30_000;
const METHOD_TIMEOUT_MS = CALL_TIMEOUT_MS + 30_000;

export class TranslationVendor {
  private readonly url: URL;

  constructor(baseUrl: string) {
    const base = new URL(baseUrl);
    if (!["http:", "https:"].includes(base.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
    this.url = new URL(`${base.href.replace(/\/$/, "")}/vendor/translations`);
  }

  async translate(ticket: Ticket, signal: AbortSignal): Promise<VendorOutcome> {
    const response = await request(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
      headersTimeout: CALL_TIMEOUT_MS,
      bodyTimeout: CALL_TIMEOUT_MS,
      body: JSON.stringify({
        idempotency_key: ticket.translationNumber,
        account: ticket.account,
        submission_number: ticket.submissionNumber,
        customer_id: ticket.customerId,
        document_name: ticket.documentName,
        target_language: ticket.targetLanguage,
      }),
    });
    if (response.statusCode !== 200) {
      await response.body.dump();
      const message = `Vendor returned HTTP ${response.statusCode}`;
      if (response.statusCode >= 400 && response.statusCode < 500 &&
          ![408, 425, 429].includes(response.statusCode)) {
        return { error: message };
      }
      throw new Error(message);
    }
    const result = await response.body.json() as Partial<VendorResult> | null;
    if (!result || typeof result.vendor_job_id !== "string" ||
        result.submission_number !== ticket.submissionNumber ||
        result.target_language !== ticket.targetLanguage || result.status !== "translated") {
      throw new Error("Vendor returned an invalid translation result");
    }
    return { result: result as VendorResult };
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Call the vendor with the translation number as the idempotency reference."
class TranslateDocument implements Step<Ticket> {
  constructor(private readonly vendor: TranslationVendor) {}

  getStepType(): string { return "TranslateDocument"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: METHOD_TIMEOUT_MS,
      heartbeatTimeoutMs: METHOD_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 3 * METHOD_TIMEOUT_MS + 60_000 },
      executeFailure: ExecuteFailure.proceedTo(AwaitVendorSettlement),
    };
  }

  async execute(context: Context, ticket: Ticket): Promise<StepDecision> {
    // Retries reuse the first snapshot. A retry must reconcile any call that
    // might have been sent by the first attempt, using the same vendor key.
    if (stopRequested.get(context)) {
      return goTo(FinishTranslation, { stopped: true });
    }
    const outcome = await this.vendor.translate(ticket, context.cancellationSignal);
    return goTo(FinishTranslation, outcome);
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Wait out the vendor response window after retries fail to confirm the outcome."
class AwaitVendorSettlement implements Step<Ticket> {
  getStepType(): string { return "AwaitVendorSettlement"; }

  getStepOptions(): StepOptions { return { waitForFailure: "proceed" }; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(VENDOR_WINDOW_MS, "vendor-settlement"));
  }

  execute(context: Context): StepDecision {
    if (!context.hasTimerFired()) {
      return goTo(AwaitVendorSettlement, translationTicket.get(context));
    }
    return goTo(FinishTranslation, { error: "Vendor outcome could not be confirmed" });
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Record success, failure, or the operator's stop after the vendor call has settled."
class FinishTranslation implements Step<TranslationOutcome> {
  getStepType(): string { return "FinishTranslation"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [stopRequested.lock()] };
  }

  execute(context: Context, outcome: TranslationOutcome): StepDecision {
    const finalOutcome: TranslationOutcome = stopRequested.get(context) ? { stopped: true } : outcome;
    translationOutcome.set(context, finalOutcome);
    if ("result" in finalOutcome) return forceComplete(finalOutcome.result);
    if ("error" in finalOutcome) return forceFail(finalOutcome.error);
    return forceFail("Stopped by operator");
  }
}

export class DocumentTranslation implements Flow<Ticket> {
  private readonly translateDocument: TranslateDocument;
  private readonly awaitVendorSettlement = new AwaitVendorSettlement();
  private readonly finishTranslation = new FinishTranslation();

  constructor(vendor: TranslationVendor) {
    this.translateDocument = new TranslateDocument(vendor);
  }

  getFlowType(): string { return "DocumentTranslation"; }

  getSteps(): StepList<Ticket> {
    return StepList.startStep(this.translateDocument).otherSteps(
      this.awaitVendorSettlement, this.finishTranslation,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [translationTicket, translationOutcome, stopRequested] };
  }

  @rpc({ lockAttributes: [stopRequested.lock()], outputCodec: booleanCodec })
  stop(context: Context): RPCResult<boolean> {
    if (translationOutcome.get(context)) return { output: false };
    stopRequested.set(context, true);
    return { output: true };
  }
}

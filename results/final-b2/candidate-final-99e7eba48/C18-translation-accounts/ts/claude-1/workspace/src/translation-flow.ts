import {
  Attribute,
  Channel,
  ExecuteFailure,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IndexType,
  StepList,
  Timer,
  Wait,
  declareRPCMethod,
  doubleCodec,
  gracefulComplete,
  goTo,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { REOFFER_DELAY_MS, VENDOR_POLL_INTERVAL_MS, accountFlowId, accountNumberForCustomer } from "./config.js";
import {
  admissionDecisionCodec,
  offerInputCodec,
  requestCodecDecode,
  translationRequestCodec,
  type AdmissionDecision,
  type OfferInput,
} from "./contracts.js";
import type { DexRuntime } from "./runtime.js";
import { ensureAccountOpen } from "./vendor-account-flow.js";
import type { VendorService } from "./vendor.js";

/** The translation request of the customer; the Flow start input. */
export interface TranslationRequest {
  readonly customerId: string;
  readonly documentText: string;
  readonly targetLanguage: string;
}

/** submitted, offered, translating, translated, failed, waiting-to-reoffer, retry-requested */
// dex:indexed-attribute attribute-key:translation-status index-key:keyword1 index-type:keyword value-type:string description:"Translation status"
export const translationStatus = new Attribute("translation-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
export const vendorAccountNumber = new Attribute("vendor-account-number", doubleCodec);
export const translatedDocument = new Attribute("translated-document", stringCodec);
export const failureReason = new Attribute("failure-reason", stringCodec);
/** Answers of the vendor account to this translation's offers. */
const admissionDecisions = new Channel("admission-decisions", admissionDecisionCodec);
/** Operator retry requests for a failed translation. */
const retryRequests = new Channel("retry-requests", stringCodec);

const jobHandle = jsonCodec<{ jobId: string }>({
  typeName: "VendorJobHandle",
  decode: (value) => {
    const jobId = (value as { jobId?: unknown } | null)?.jobId;
    if (typeof jobId !== "string") throw new TypeError("invalid job handle");
    return { jobId };
  },
});

const GONE_ERRORS = [FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError];

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Choose the vendor account of the customer and make the first offer."
class AssignVendorAccount implements Step<TranslationRequest> {
  public readonly inputCodec = translationRequestCodec;

  public getStepType(): string {
    return "AssignVendorAccount";
  }

  public execute(context: Context, request: TranslationRequest): StepDecision {
    vendorAccountNumber.set(context, accountNumberForCustomer(request.customerId));
    translationStatus.set(context, "submitted");
    return goTo(OfferToAccount, { request, round: 1 });
  }
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Offer the document to its vendor account, opening the account when it is closed."
class OfferToAccount implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "OfferToAccount";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      // A document is never dropped: when attempts run out it waits and is offered again.
      executeRetry: { maximumAttempts: 10, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(WaitBeforeReoffer),
    };
  }

  public async execute(context: AsyncContext, input: OfferInput): Promise<StepDecision> {
    const accountNumber = vendorAccountNumber.get(context);
    await ensureAccountOpen(this.runtime, accountNumber);
    // The account may shut down between start and offer; the error then retries this Step.
    await this.runtime.client.invokeRPC(this.runtime.accountFlow.offerTranslation, accountFlowId(accountNumber), {
      translationId: context.flowId,
      round: input.round,
    });
    translationStatus.set(context, "offered");
    return goTo(AwaitAdmissionDecision, input);
  }
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Wait for the account to start the document or to hand it back."
class AwaitAdmissionDecision implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public getStepType(): string {
    return "AwaitAdmissionDecision";
  }

  public waitFor(_context: Context, _input: OfferInput): Wait {
    return Wait.until(admissionDecisions.forOne());
  }

  public execute(context: Context, input: OfferInput): StepDecision {
    const decision: AdmissionDecision | undefined = admissionDecisions.results(context)[0];
    if (decision === undefined || decision.round !== input.round) {
      return goTo(AwaitAdmissionDecision, input); // a late answer to an older offer
    }
    if (decision.decision === "start") {
      translationStatus.set(context, "translating");
      return goTo(TranslateDocument, input);
    }
    translationStatus.set(context, "waiting-to-reoffer");
    return goTo(WaitBeforeReoffer, input);
  }
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Wait before offering the document to its account again."
class WaitBeforeReoffer implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public getStepType(): string {
    return "WaitBeforeReoffer";
  }

  public waitFor(_context: Context, _input: OfferInput): Wait {
    return Wait.until(Timer.byDuration(REOFFER_DELAY_MS, "reoffer-delay"));
  }

  public execute(_context: Context, input: OfferInput): StepDecision {
    return goTo(OfferToAccount, { request: input.request, round: input.round + 1 });
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Send the document to the vendor and poll the vendor job until it is translated."
class TranslateDocument implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public constructor(private readonly vendor: VendorService) {}

  public getStepType(): string {
    return "TranslateDocument";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 6 * 60 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 20 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordTranslationFailure),
    };
  }

  public async execute(context: AsyncContext, input: OfferInput): Promise<StepDecision> {
    const accountNumber = vendorAccountNumber.get(context);
    // The heartbeat keeps the vendor job across retries, so a retry never submits twice.
    let job = context.hasLastHeartbeatValue() ? context.getLastHeartbeatValue(jobHandle) : undefined;
    if (job === undefined) {
      job = await this.vendor.submitDocument(accountNumber, `${context.flowId}`, input.request.documentText, input.request.targetLanguage);
      await context.recordHeartbeat(job, jobHandle);
    }
    for (;;) {
      const state = await this.vendor.checkJob(accountNumber, job.jobId);
      if (state.done) {
        translatedDocument.set(context, state.translatedText ?? "");
        translationStatus.set(context, "translated");
        return goTo(ReleaseVendorSlot, { request: input.request, round: input.round, outcome: "translated" });
      }
      await context.recordHeartbeat(job, jobHandle);
      await new Promise((resolve) => setTimeout(resolve, VENDOR_POLL_INTERVAL_MS)); // polling inside one Execute
      if (context.cancellationSignal.aborted) throw new Error("canceled");
    }
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Record that the vendor could not translate the document."
class RecordTranslationFailure implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public getStepType(): string {
    return "RecordTranslationFailure";
  }

  public execute(context: Context, input: OfferInput): StepDecision {
    translationStatus.set(context, "failed");
    failureReason.set(context, context.recoveryError?.detail ?? "vendor failure");
    return goTo(ReleaseVendorSlot, { request: input.request, round: input.round, outcome: "failed" });
  }
}

const releaseInputCodec = jsonCodec<{ request: TranslationRequest; round: number; outcome: "translated" | "failed" }>({
  typeName: "ReleaseInput",
  decode: (value) => {
    const v = value as { request: unknown; round: unknown; outcome: unknown };
    if (typeof v.round !== "number" || (v.outcome !== "translated" && v.outcome !== "failed")) throw new TypeError("invalid ReleaseInput");
    return { request: requestCodecDecode(v.request), round: v.round, outcome: v.outcome };
  },
});

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Give the vendor slot back to the account, then finish or wait for a retry."
class ReleaseVendorSlot implements Step<{ request: TranslationRequest; round: number; outcome: "translated" | "failed" }> {
  public readonly inputCodec = releaseInputCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "ReleaseVendorSlot";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 50, totalDurationMs: 6 * 60 * 60_000 } };
  }

  public async execute(
    context: AsyncContext,
    input: { request: TranslationRequest; round: number; outcome: "translated" | "failed" },
  ): Promise<StepDecision> {
    try {
      await this.runtime.client.invokeRPC(
        this.runtime.accountFlow.reportTranslationFinished,
        accountFlowId(vendorAccountNumber.get(context)),
        { translationId: context.flowId, round: input.round },
      );
    } catch (error: unknown) {
      if (!GONE_ERRORS.some((type) => error instanceof type)) throw error; // account already shut down: no slot to give back
    }
    if (input.outcome === "translated") return gracefulComplete(translatedDocument.get(context) ?? "");
    return goTo(AwaitRetryRequest, { request: input.request, round: input.round });
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Wait for an operator to retry the failed translation."
class AwaitRetryRequest implements Step<OfferInput> {
  public readonly inputCodec = offerInputCodec;

  public getStepType(): string {
    return "AwaitRetryRequest";
  }

  public waitFor(_context: Context, _input: OfferInput): Wait {
    return Wait.until(retryRequests.forOne());
  }

  public execute(context: Context, input: OfferInput): StepDecision {
    translationStatus.set(context, "retry-requested");
    failureReason.delete(context);
    return goTo(OfferToAccount, { request: input.request, round: input.round + 1 });
  }
}

/** One document translation. Its Flow ID is the translation number. */
export class TranslationFlow implements Flow<TranslationRequest> {
  private readonly assignVendorAccount = new AssignVendorAccount();
  private readonly offerToAccount: OfferToAccount;
  private readonly awaitAdmissionDecision = new AwaitAdmissionDecision();
  private readonly waitBeforeReoffer = new WaitBeforeReoffer();
  private readonly translateDocument: TranslateDocument;
  private readonly recordTranslationFailure = new RecordTranslationFailure();
  private readonly releaseVendorSlot: ReleaseVendorSlot;
  private readonly awaitRetryRequest = new AwaitRetryRequest();

  public constructor(runtime: DexRuntime, vendor: VendorService) {
    this.offerToAccount = new OfferToAccount(runtime);
    this.translateDocument = new TranslateDocument(vendor);
    this.releaseVendorSlot = new ReleaseVendorSlot(runtime);
  }

  public getFlowType(): string {
    return "TranslationFlow";
  }

  public getSteps(): StepList<TranslationRequest> {
    return StepList.startStep(this.assignVendorAccount).otherSteps(
      this.offerToAccount,
      this.awaitAdmissionDecision,
      this.waitBeforeReoffer,
      this.translateDocument,
      this.recordTranslationFailure,
      this.releaseVendorSlot,
      this.awaitRetryRequest,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [translationStatus, vendorAccountNumber, translatedDocument, failureReason],
      channels: [admissionDecisions, retryRequests],
    };
  }

  /** The vendor account answers an offer: start now, or offer again later. */
  public receiveAdmissionDecision(context: Context, decision: AdmissionDecision): void {
    admissionDecisions.publish(context, decision);
  }

  /** Operator action: offer a failed translation again. Ignored unless it failed. */
  public retryTranslation(context: Context): void {
    if (translationStatus.get(context) === "failed") retryRequests.publish(context, "retry");
  }
}

declareRPCMethod(TranslationFlow, "receiveAdmissionDecision", { inputCodec: admissionDecisionCodec });
declareRPCMethod(TranslationFlow, "retryTranslation", {});

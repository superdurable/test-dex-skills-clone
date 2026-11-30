import { setTimeout as sleep } from "node:timers/promises";
import {
  Attribute, Channel, ExecuteFailure, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, StepList,
  Timer, Wait, booleanCodec, declareRPCMethod, doubleCodec, goTo, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { REOFFER_DELAY_MS } from "./accounts.js";
import { openAccount, type Directory } from "./directory.js";
import { getVendorStatus, submitToVendor, VENDOR_POLL_INTERVAL_MS } from "./vendor.js";

/** The translation number is the Flow ID of the job. */
export interface TranslationRequest {
  readonly translationId: string;
  readonly customerId: string;
  readonly accountFlowId: string;
  readonly documentRef: string;
  readonly targetLanguage: string;
}

interface Finish {
  readonly request: TranslationRequest;
  readonly outcome: "translated" | "failed";
}

export type TranslationStatus =
  | "queued-at-account" | "waiting-to-reoffer" | "translating" | "translated" | "failed" | "retry-requested";

export const translationStatus = new Attribute("translation-status", stringCodec);
export const translationAccount = new Attribute("translation-account", stringCodec);
export const translatedDocumentRef = new Attribute("translated-document-ref", stringCodec);
export const failureReason = new Attribute("failure-reason", stringCodec);
// True from the moment the account grants a slot until this job gives it back.
const slotHeld = new Attribute("slot-held", booleanCodec);
const vendorAttempts = new Attribute("vendor-attempts", doubleCodec);
const slotAnswers = new Channel("slot-answers", stringCodec); // "granted" | "released"
const retryRequests = new Channel("retry-requests", stringCodec);

const requestCodec = jsonCodec<TranslationRequest>({ typeName: "TranslationRequest" });
const finishCodec = jsonCodec<Finish>({ typeName: "TranslationFinish" });

const patientRetry = { initialIntervalMs: 1_000, backoffCoefficient: 2, maximumIntervalMs: 60_000, maximumAttempts: 10 };

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Offers the document to its vendor account; a refusal or an unreachable account leads to a later new offer."
class OfferToAccount implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public constructor(private readonly directory: Directory) {}
  public getStepType(): string { return "OfferToAccount"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: patientRetry,
      executeFailure: ExecuteFailure.proceedTo(WaitBeforeReoffer),
    };
  }
  public async execute(context: Context, request: TranslationRequest): Promise<StepDecision> {
    translationAccount.set(context, request.accountFlowId);
    const answer = await this.offer(request);
    if (answer === "accepted") {
      translationStatus.set(context, "queued-at-account");
      return goTo(AwaitSlot, request);
    }
    translationStatus.set(context, "waiting-to-reoffer");
    return goTo(WaitBeforeReoffer, request);
  }
  private async offer(request: TranslationRequest): Promise<string> {
    const { client, accountFlow } = this.directory;
    const send = () => client.invokeRPC(accountFlow.offerTranslation, request.accountFlowId, request.translationId);
    let answer: string | undefined;
    try {
      answer = await send();
    } catch (error: unknown) {
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error; // lock conflicts and closing races retry
    }
    if (answer === "accepted" || answer === "full") return answer;
    // The account is shut down, or still closing. A document sent to a shut-down account opens it
    // again; a start while it is still closing is a no-op, and the offer is repeated later.
    await openAccount(this.directory, request.accountFlowId);
    return send().catch((error: unknown) => {
      if (error instanceof FlowNotActiveOrNotFoundError) return "closed";
      throw error;
    });
  }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Waits a fixed delay, then offers the document to its account again."
class WaitBeforeReoffer implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "WaitBeforeReoffer"; }
  public waitFor(_context: Context, _request: TranslationRequest): Wait {
    return Wait.until(Timer.byDuration(REOFFER_DELAY_MS, "reoffer-delay"));
  }
  public execute(_context: Context, request: TranslationRequest): StepDecision {
    return goTo(OfferToAccount, request);
  }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Waits in the account's waiting list until the account grants a translation slot or hands the document back."
class AwaitSlot implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "AwaitSlot"; }
  public waitFor(_context: Context, _request: TranslationRequest): Wait {
    return Wait.until(slotAnswers.forOne("slot-answer"));
  }
  public execute(context: Context, request: TranslationRequest): StepDecision {
    const [answer] = slotAnswers.results(context);
    if (answer === "granted") return goTo(TranslateWithVendor, request);
    translationStatus.set(context, "waiting-to-reoffer");
    return goTo(WaitBeforeReoffer, request);
  }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Submits the document to the vendor and polls until the translation is done, which can take hours."
class TranslateWithVendor implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "TranslateWithVendor"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 24 * 60 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { initialIntervalMs: 5_000, backoffCoefficient: 2, maximumIntervalMs: 120_000, maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordTranslationFailure),
    };
  }
  public async execute(context: AsyncContext, request: TranslationRequest): Promise<StepDecision> {
    translationStatus.set(context, "translating");
    // The key is stable across retries of this Execute and changes only on an operator retry.
    const idempotencyKey = `${context.flowId}:${vendorAttempts.get(context)}`;
    let vendorJobId: string;
    if (context.hasLastHeartbeatValue()) {
      vendorJobId = context.getLastHeartbeatValue(stringCodec) as string;
    } else {
      ({ vendorJobId } = await submitToVendor(request.accountFlowId, idempotencyKey, request.documentRef, request.targetLanguage));
      await context.recordHeartbeat(vendorJobId, stringCodec);
    }
    for (;;) {
      const status = await getVendorStatus(request.accountFlowId, vendorJobId);
      if (status.state === "done") {
        translatedDocumentRef.set(context, status.translatedDocumentRef);
        return goTo(ReleaseSlot, { request, outcome: "translated" } satisfies Finish);
      }
      if (status.state === "failed") throw new Error(`vendor failed: ${status.reason}`);
      await context.recordHeartbeat(vendorJobId, stringCodec);
      await sleep(VENDOR_POLL_INTERVAL_MS, undefined, { signal: context.cancellationSignal });
    }
  }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Records why the vendor translation failed and gives the slot back."
class RecordTranslationFailure implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "RecordTranslationFailure"; }
  public execute(context: Context, request: TranslationRequest): StepDecision {
    failureReason.set(context, context.recoveryError?.detail ?? "vendor translation failed");
    return goTo(ReleaseSlot, { request, outcome: "failed" } satisfies Finish);
  }
}

// dex:group group-id:release group-label:"Release slot"
// dex:explanation text:"Tells the account the translation is over so its slot can be reused, then completes or waits for an operator."
class ReleaseSlot implements Step<Finish> {
  public readonly inputCodec = finishCodec;
  public constructor(private readonly directory: Directory) {}
  public getStepType(): string { return "ReleaseSlot"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: patientRetry,
      executeFailure: ExecuteFailure.proceedTo(ConcludeWithoutRelease),
    };
  }
  public async execute(context: Context, finish: Finish): Promise<StepDecision> {
    const { client, accountFlow } = this.directory;
    try {
      await client.invokeRPC(accountFlow.reportTranslationFinished, finish.request.accountFlowId, finish.request.translationId);
    } catch (error: unknown) {
      // A closed account has nothing to release. Closing races retry.
      if (error instanceof FlowClosingError) throw error;
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
    }
    slotHeld.set(context, false);
    recordOutcome(context, finish);
    if (finish.outcome === "translated") return gracefulComplete(translatedDocumentRef.get(context));
    return goTo(AwaitOperatorRetry, finish.request);
  }
}

// dex:group group-id:release group-label:"Release slot"
// dex:explanation text:"Ends the job when the account cannot be told; the account's reconcile loop frees the slot."
class ConcludeWithoutRelease implements Step<Finish> {
  public readonly inputCodec = finishCodec;
  public getStepType(): string { return "ConcludeWithoutRelease"; }
  public execute(context: Context, finish: Finish): StepDecision {
    slotHeld.set(context, false);
    recordOutcome(context, finish);
    if (finish.outcome === "translated") return gracefulComplete(translatedDocumentRef.get(context));
    return goTo(AwaitOperatorRetry, finish.request);
  }
}

function recordOutcome(context: Context, finish: Finish): void {
  translationStatus.set(context, finish.outcome);
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Keeps a failed job open until an operator retries it or stops it."
class AwaitOperatorRetry implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "AwaitOperatorRetry"; }
  public waitFor(_context: Context, _request: TranslationRequest): Wait {
    return Wait.until(retryRequests.forOne("operator-retry"));
  }
  public execute(context: Context, request: TranslationRequest): StepDecision {
    vendorAttempts.set(context, vendorAttempts.get(context) + 1);
    return goTo(OfferToAccount, request);
  }
}

/** One translation of one document. Its Flow ID is the translation number operators use. */
export class TranslationJobFlow implements Flow<TranslationRequest> {
  private readonly offerToAccount: OfferToAccount;
  private readonly waitBeforeReoffer = new WaitBeforeReoffer();
  private readonly awaitSlot = new AwaitSlot();
  private readonly translateWithVendor = new TranslateWithVendor();
  private readonly recordTranslationFailure = new RecordTranslationFailure();
  private readonly releaseSlot: ReleaseSlot;
  private readonly concludeWithoutRelease = new ConcludeWithoutRelease();
  private readonly awaitOperatorRetry = new AwaitOperatorRetry();

  public constructor(directory: Directory) {
    this.offerToAccount = new OfferToAccount(directory);
    this.releaseSlot = new ReleaseSlot(directory);
  }

  public getFlowType(): string { return "TranslationJobFlow"; }

  public getSteps(): StepList<TranslationRequest> {
    return StepList.startStep(this.offerToAccount).otherSteps(
      this.waitBeforeReoffer, this.awaitSlot, this.translateWithVendor, this.recordTranslationFailure,
      this.releaseSlot, this.concludeWithoutRelease, this.awaitOperatorRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        translationStatus, translationAccount, translatedDocumentRef, failureReason, slotHeld, vendorAttempts,
      ],
      channels: [slotAnswers, retryRequests],
    };
  }

  /** From the account: a slot is free for this document. Repeating the call is harmless. */
  public grantTranslationSlot(context: Context): RPCResult<boolean> {
    const status = translationStatus.get(context);
    if (status === "translated" || status === "failed") return { output: false };
    if (!slotHeld.get(context)) {
      slotHeld.set(context, true);
      slotAnswers.publish(context, "granted");
    }
    return { output: true };
  }

  /** From a closing account: the document is handed back and will be offered again later. */
  public releaseTranslationOffer(context: Context): RPCResult<boolean> {
    if (slotHeld.get(context)) return { output: false };
    slotAnswers.publish(context, "released");
    return { output: true };
  }

  /** Operator: run a failed translation again. */
  public retryTranslation(context: Context): RPCResult<boolean> {
    if (translationStatus.get(context) !== "failed") return { output: false };
    translationStatus.set(context, "retry-requested");
    retryRequests.publish(context, "retry");
    return { output: true };
  }
}

declareRPCMethod(TranslationJobFlow, "grantTranslationSlot", { outputCodec: booleanCodec, lockAttributes: [slotHeld.lock()] });
declareRPCMethod(TranslationJobFlow, "releaseTranslationOffer", { outputCodec: booleanCodec, lockAttributes: [slotHeld.lock()] });
declareRPCMethod(TranslationJobFlow, "retryTranslation", { outputCodec: booleanCodec, lockAttributes: [translationStatus.lock()] });

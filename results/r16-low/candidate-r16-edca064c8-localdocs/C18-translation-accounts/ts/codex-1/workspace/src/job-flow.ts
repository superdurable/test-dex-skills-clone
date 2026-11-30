import {
  Attribute, Channel, ExecuteFailure, InitialAttribute, StepList, Timer, Wait,
  booleanCodec, voidCodec, forceComplete, forceFail, goTo, jsonCodec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { AccountAccess, type Admission } from "./account-flow.js";
import { jobRunCodec, orderCodec, pollDelay, vendorTimeoutMs, type JobRun, type TranslationOrder, type VendorResult } from "./model.js";
import { TranslationVendor, type VendorOutcome } from "./vendor.js";

export interface JobProgress {
  phase: Exclude<Admission, "granted"> | "offering" | "translating" | "settling" | "translated" | "failed" | "stopped";
  stopRequested: boolean;
  result?: VendorResult;
  error?: string;
}

export const jobOrder = new Attribute("order", orderCodec);
export const jobProgress = new Attribute("progress", jsonCodec<JobProgress>());
const progressLock = [jobProgress.lock()];
const stopRequests = new Channel("stop-requests", booleanCodec);
const maxVendorAttempts = 3;

interface CallAttempt {
  tryNumber: number;
  previouslyUncertain: boolean;
}
const attemptCodec = jsonCodec<CallAttempt>();
const outcomeCodec = jsonCodec<VendorOutcome>();

export function initialJobAttributes(order: TranslationOrder) {
  return [InitialAttribute.of(jobOrder, order),
    InitialAttribute.of(jobProgress, { phase: "offering", stopRequested: false })];
}

function jobIdentity(context: Context): JobRun {
  return { translationNumber: context.flowId, runId: context.runId };
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Offer the document to its account and preserve the request if it is refused."
class OfferDocument implements Step<void> {
  public readonly inputCodec = voidCodec;
  constructor(private readonly intake: AccountAccess) {}
  getStepType(): string { return "OfferDocument"; }
  getStepOptions(): StepOptions {
    return {
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(DelayOffer),
    };
  }
  async execute(context: Context, _input: void): Promise<StepDecision> {
    if (jobProgress.get(context)!.stopRequested) return goTo(WithdrawDocument, undefined);
    const admission = await this.intake.offer(
      jobOrder.get(context)!.account, jobIdentity(context), context.flowStartedAt, context.cancellationSignal,
    );
    return goTo(ApplyAdmission, { admission });
  }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Commit the latest admission decision and start work only after a slot is granted."
class ApplyAdmission implements Step<{ admission: Admission }> {
  getStepType(): string { return "ApplyAdmission"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: progressLock }; }
  execute(context: Context, { admission }: { admission: Admission }): StepDecision {
    const progress = jobProgress.get(context)!;
    if (progress.stopRequested) return goTo(WithdrawDocument, undefined);
    if (admission === "granted") {
      jobProgress.set(context, { ...progress, phase: "translating" });
      return goTo(CallVendor, { tryNumber: 1, previouslyUncertain: false });
    }
    if (progress.phase !== admission && (admission !== "unavailable" || progress.phase === "offering")) {
      jobProgress.set(context, { ...progress, phase: admission });
    }
    return goTo(DelayOffer, undefined);
  }
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Wait durably before offering a document again, or wake on a stop request."
class DelayOffer implements Step<void> {
  public readonly inputCodec = voidCodec;
  constructor(private readonly pollMs: number) {}
  getStepType(): string { return "DelayOffer"; }
  waitFor(context: Context): Wait {
    const phase = jobProgress.get(context)!.phase;
    const multiplier = phase === "closed" ? 5 : phase === "full" ? 3 : 1;
    const duration = pollDelay(this.pollMs * multiplier);
    return Wait.anyOf(stopRequests.forOne(), Timer.byDuration(duration));
  }
  execute(): StepDecision { return goTo(OfferDocument, undefined); }
}

// dex:group group-id:stop group-label:"Stop queued work"
// dex:explanation text:"Remove a stopped document from the waiting list before closing its job."
class WithdrawDocument implements Step<void> {
  public readonly inputCodec = voidCodec;
  constructor(private readonly intake: AccountAccess) {}
  getStepType(): string { return "WithdrawDocument"; }
  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(DelayOffer) };
  }
  async execute(context: Context): Promise<StepDecision> {
    await this.intake.withdraw(jobOrder.get(context)!.account, jobIdentity(context));
    return goTo(FinishTranslation, { error: "Stopped by operator" });
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Call the vendor with the translation number as its idempotency reference."
class CallVendor implements Step<CallAttempt> {
  public readonly inputCodec = attemptCodec;
  constructor(private readonly vendor: TranslationVendor) {}
  getStepType(): string { return "CallVendor"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: vendorTimeoutMs + 30_000,
      heartbeatTimeoutMs: vendorTimeoutMs + 30_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(RecoverVendorCall),
    };
  }
  async execute(context: Context, attempt: CallAttempt): Promise<StepDecision> {
    if (jobProgress.get(context)!.stopRequested) {
      if (attempt.previouslyUncertain) return goTo(HoldForVendor, { error: "Stopped by operator" });
      return goTo(FinishTranslation, { error: "Stopped by operator" });
    }
    context.cancellationSignal.throwIfAborted();
    const outcome = await this.vendor.translate(jobOrder.get(context)!, context.cancellationSignal);
    if ("error" in outcome && attempt.previouslyUncertain) return goTo(HoldForVendor, outcome);
    return goTo(FinishTranslation, outcome);
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Retry an unconfirmed vendor call with the same reference or wait out its maximum duration."
class RecoverVendorCall implements Step<CallAttempt> {
  public readonly inputCodec = attemptCodec;
  getStepType(): string { return "RecoverVendorCall"; }
  waitFor(): Wait { return Wait.anyOf(stopRequests.forOne(), Timer.byDuration(5_000)); }
  execute(context: Context, attempt: CallAttempt): StepDecision {
    if (jobProgress.get(context)!.stopRequested || attempt.tryNumber >= maxVendorAttempts) {
      return goTo(HoldForVendor, { error: "Vendor outcome could not be confirmed" });
    }
    return goTo(CallVendor, { tryNumber: attempt.tryNumber + 1, previouslyUncertain: true });
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Record uncertainty and retain the slot until a vendor call is guaranteed to have ended."
class HoldForVendor implements Step<VendorOutcome> {
  public readonly inputCodec = outcomeCodec;
  getStepType(): string { return "HoldForVendor"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: progressLock }; }
  execute(context: Context, outcome: VendorOutcome): StepDecision {
    jobProgress.set(context, { ...jobProgress.get(context)!, phase: "settling" });
    return goTo(AwaitVendorSettlement, outcome);
  }
}

// dex:group group-id:translate group-label:"Translate document"
// dex:explanation text:"Wait out the vendor's six-hour call bound before releasing an uncertain slot."
class AwaitVendorSettlement implements Step<VendorOutcome> {
  public readonly inputCodec = outcomeCodec;
  getStepType(): string { return "AwaitVendorSettlement"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(vendorTimeoutMs)); }
  execute(_context: Context, outcome: VendorOutcome): StepDecision {
    return goTo(FinishTranslation, outcome);
  }
}

// dex:group group-id:result group-label:"Translation result"
// dex:explanation text:"Store the vendor result or a stopped or failed outcome for operator lookup."
class FinishTranslation implements Step<VendorOutcome> {
  public readonly inputCodec = outcomeCodec;
  getStepType(): string { return "FinishTranslation"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: progressLock }; }
  execute(context: Context, outcome: VendorOutcome): StepDecision {
    const progress = jobProgress.get(context)!;
    if (progress.stopRequested) {
      const result = "result" in outcome ? outcome.result : undefined;
      jobProgress.set(context, { ...progress, phase: "stopped", result });
      return forceFail("Stopped by operator");
    }
    if ("error" in outcome) {
      jobProgress.set(context, { ...progress, phase: "failed", error: outcome.error });
      return forceFail(outcome.error);
    }
    jobProgress.set(context, { ...progress, phase: "translated", result: outcome.result });
    return forceComplete(outcome.result);
  }
}

export class TranslationJobFlow implements Flow<void> {
  private readonly offerDocument: OfferDocument;
  private readonly applyAdmission = new ApplyAdmission();
  private readonly delayOffer: DelayOffer;
  private readonly withdrawDocument: WithdrawDocument;
  private readonly callVendor: CallVendor;
  private readonly recoverVendorCall = new RecoverVendorCall();
  private readonly holdForVendor = new HoldForVendor();
  private readonly awaitVendorSettlement = new AwaitVendorSettlement();
  private readonly finishTranslation = new FinishTranslation();

  constructor(intake: AccountAccess, vendor: TranslationVendor, pollMs: number) {
    this.offerDocument = new OfferDocument(intake);
    this.delayOffer = new DelayOffer(pollMs);
    this.withdrawDocument = new WithdrawDocument(intake);
    this.callVendor = new CallVendor(vendor);
  }

  getFlowType(): string { return "TranslationJobFlow"; }
  getSteps(): StepList<void> {
    return StepList.startStep(this.offerDocument).otherSteps(
      this.applyAdmission, this.delayOffer, this.withdrawDocument, this.callVendor,
      this.recoverVendorCall, this.holdForVendor, this.awaitVendorSettlement, this.finishTranslation,
    );
  }
  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [jobOrder, jobProgress], channels: [stopRequests] };
  }

  @rpc({})
  readJob(context: Context): RPCResult<{ order: TranslationOrder; progress: JobProgress }> {
    return { output: { order: jobOrder.get(context)!, progress: jobProgress.get(context)! } };
  }

  @rpc({ lockAttributes: progressLock })
  stopJob(context: Context): RPCResult<{ accepted: boolean }> {
    const progress = jobProgress.get(context)!;
    if (["translated", "failed", "stopped"].includes(progress.phase)) {
      return { output: { accepted: false } };
    }
    if (!progress.stopRequested) {
      jobProgress.set(context, { ...progress, stopRequested: true });
      stopRequests.publish(context, true);
    }
    return { output: { accepted: true } };
  }
}

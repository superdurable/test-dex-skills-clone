import {
  type Context, type Flow, type RPCResult, type Step, type StepDecision, type StepOptions,
  Attribute, ExecuteFailure, StepList, Timer, Wait, declareRPCMethod, forceComplete, forceFail, goTo, jsonCodec,
} from "@superdurable/dex";
import {
  type Job, type TranslationRecord, type VendorOutcome, jobCodec,
  vendorCallMs,
} from "./model.js";
import type { TranslationVendor } from "./vendor.js";

export const translationJob = new Attribute("translation-job", jobCodec);
export const translationRecord = new Attribute("translation-record", jsonCodec<TranslationRecord>());
const recordLocks = [translationRecord.lock()];

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Authorize the vendor call unless an operator has already stopped the job."
class BeginTranslation implements Step<Job> {
  readonly inputCodec = jobCodec;
  getStepType() { return "BeginTranslation"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: recordLocks }; }

  execute(context: Context, job: Job): StepDecision {
    if (translationRecord.get(context)?.status === "stopping") {
      translationRecord.set(context, { status: "stopped" });
      return forceComplete({ status: "stopped" });
    }
    translationRecord.set(context, { status: "translating" });
    return goTo(CallVendor, job);
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Translate the document using its translation number as the vendor reference."
class CallVendor implements Step<Job> {
  readonly inputCodec = jobCodec;
  constructor(private readonly vendor: TranslationVendor) {}
  getStepType() { return "CallVendor"; }
  getStepOptions(): StepOptions {
    const attemptMs = vendorCallMs + 60_000;
    return {
      executeMethodTimeoutMs: attemptMs,
      heartbeatTimeoutMs: attemptMs,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 3 * attemptMs },
      executeFailure: ExecuteFailure.proceedTo(AwaitUncertainVendorCall),
    };
  }

  async execute(context: Context, job: Job): Promise<StepDecision> {
    const outcome = await this.vendor.translate(job, context.cancellationSignal);
    return goTo(FinishTranslation, outcome);
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Hold the account slot while a vendor call with an unknown outcome could still be running."
class AwaitUncertainVendorCall implements Step<Job> {
  readonly inputCodec = jobCodec;
  getStepType() { return "AwaitUncertainVendorCall"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(vendorCallMs)); }

  execute(): StepDecision {
    return goTo(FinishTranslation, { error: "Vendor call outcome could not be confirmed" });
  }
}

// dex:group group-id:translation group-label:"Translation"
// dex:explanation text:"Commit the vendor result or error and apply any recorded stop request."
class FinishTranslation implements Step<VendorOutcome> {
  getStepType() { return "FinishTranslation"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: recordLocks }; }

  execute(context: Context, outcome: VendorOutcome): StepDecision {
    if (translationRecord.get(context)?.status === "stopping") {
      translationRecord.set(context, { status: "stopped", ...outcome });
      return forceComplete({ status: "stopped" });
    }
    if ("error" in outcome) {
      translationRecord.set(context, { status: "failed", error: outcome.error });
      return forceFail(outcome.error);
    }
    translationRecord.set(context, { status: "translated", result: outcome.result });
    return forceComplete(outcome.result);
  }
}

export class TranslationFlow implements Flow<Job> {
  private readonly callVendor: CallVendor;
  private readonly begin = new BeginTranslation();
  private readonly awaitUncertain = new AwaitUncertainVendorCall();
  private readonly finish = new FinishTranslation();

  constructor(vendor: TranslationVendor) { this.callVendor = new CallVendor(vendor); }
  getFlowType() { return "Translation"; }
  getSteps() { return StepList.startStep(this.begin).otherSteps(this.callVendor, this.awaitUncertain, this.finish); }
  getPersistenceSchema() { return { attributes: [translationJob, translationRecord] }; }

  readTranslation(context: Context): RPCResult<{ job: Job; record: TranslationRecord }> {
    return {
      output: {
        job: translationJob.get(context)!,
        record: { ...translationRecord.get(context)!, runId: context.runId },
      },
    };
  }

  stopTranslation(context: Context): RPCResult<{ status: TranslationRecord["status"] }> {
    const { status } = translationRecord.get(context)!;
    if (status === "scheduled" || status === "translating") {
      translationRecord.set(context, { status: "stopping" });
      return { output: { status: "stopping" } };
    }
    return { output: { status } };
  }
}

declareRPCMethod(TranslationFlow, "readTranslation");
declareRPCMethod(TranslationFlow, "stopTranslation", { lockAttributes: recordLocks });

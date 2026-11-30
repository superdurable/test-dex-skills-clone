import {
  Attribute, booleanCodec, deadEnd, DexServiceError, ExecuteFailure, goTo,
  jsonCodec, rpc, StepList, StepMovement, Timer, Wait,
} from "@superdurable/dex";
import type { Client, Context, Flow, RPCResult, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { accountState, eligible, VendorAccountFlow } from "./account.js";
import type { Document } from "./domain.js";
import { HOUR_MS, TRANSLATE_STEP_TIMEOUT_MS, VENDOR_MAX_MS, Vendor } from "./vendor.js";
import type { Outcome } from "./vendor.js";

interface JobAttempt {
  document: Document;
  number: number;
}

interface OfferAttempt extends JobAttempt {
  round: number;
  delayMs: number;
}

interface ReleaseAttempt extends JobAttempt {
  outcome: Outcome;
  delayMs?: number;
}

type Progress =
  | { status: "awaiting_account" | "queued" | "running"; number: number }
  | (Outcome & { number: number });

const listDelayMs = 2_000;
const refusedDelayMs = 5_000;
export const documentAttribute = new Attribute("document", jsonCodec<Document>());
export const progress = new Attribute("progress", jsonCodec<Progress>());
export const stopRequested = new Attribute("stop-requested", booleanCodec);

const controlLock = [stopRequested.lock()];
const shortRetry = { initialIntervalMs: 1_000, maximumIntervalMs: 10_000, maximumAttempts: 3 };

function ticketFor(job: JobAttempt): string {
  return job.document.translation_number + "/" + job.number;
}

function terminal(status: Progress["status"]): boolean {
  return status === "stopped" || status === "failed" || status === "translated";
}

// dex:group group-id:admission group-label:"Account admission"
// dex:explanation text:"Offer the document to its account and durably wait if it cannot start."
class SeekAccountSlot implements Step<OfferAttempt> {
  constructor(private readonly client: () => Client, private readonly account: VendorAccountFlow) {}
  getStepType(): string { return "SeekAccountSlot"; }
  getStepOptions(): StepOptions {
    return {
      executeRetry: shortRetry,
      executeFailure: ExecuteFailure.proceedTo(SeekAccountSlot, { executeRetry: shortRetry }),
    };
  }

  waitFor(_context: Context, job: OfferAttempt): Wait {
    if (job.delayMs === 0) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(job.delayMs, "offer-again"));
  }

  async execute(context: Context, job: OfferAttempt): Promise<StepDecision> {
    if (stopRequested.get(context)) {
      return goTo(ReleaseAccountSlot, { ...job, outcome: { status: "stopped" } });
    }

    const account = job.document.account;
    const ticket = ticketFor(job);
    const getClient = this.client;
    const client = getClient();
    try {
      if (progress.get(context)?.status === "queued") {
        const [state] = await client.getAttributes(account, accountState);
        const position = state?.waiting.indexOf(ticket) ?? -1;
        if (state && position >= 0 && !eligible(state, position)) {
          return goTo(SeekAccountSlot, { ...job, delayMs: listDelayMs });
        }
      }

      context.cancellationSignal.throwIfAborted();
      const reply = await client.invokeRPCWithOptions(this.account.offer, account, ticket, {
        requestId: ticket + "/offer/" + job.round,
      });
      if (reply === "granted") return goTo(BeginTranslation, job);
      const queued = reply === "queued";
      progress.set(context, { status: queued ? "queued" : "awaiting_account", number: job.number });
      return goTo(SeekAccountSlot, {
        ...job,
        round: job.round + 1,
        delayMs: (queued ? listDelayMs : refusedDelayMs) + Math.floor(Math.random() * 3) * 1_000,
      });
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
      // Reuse the same RPC request identity when its outcome might be unknown.
      return goTo(SeekAccountSlot, { ...job, delayMs: listDelayMs });
    }
  }
}

// dex:group group-id:work group-label:"Translation"
// dex:explanation text:"Check operator stop requests before beginning the authorized translation."
class BeginTranslation implements Step<JobAttempt> {
  getStepType(): string { return "BeginTranslation"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: controlLock, executeFailure: ExecuteFailure.proceedTo(BeginTranslation, { executeLockAttributes: controlLock }) };
  }

  execute(context: Context, job: JobAttempt): StepDecision {
    if (stopRequested.get(context)) {
      return goTo(ReleaseAccountSlot, { ...job, outcome: { status: "stopped" } });
    }
    progress.set(context, { status: "running", number: job.number });
    return goTo(TranslateDocument, job);
  }
}

// dex:group group-id:work group-label:"Translation"
// dex:explanation text:"Call the vendor using the translation number as its stable reference."
class TranslateDocument implements Step<JobAttempt> {
  constructor(
    private readonly vendor: Vendor,
    private readonly readStop: (flowId: string) => Promise<boolean | undefined>,
  ) {}
  getStepType(): string { return "TranslateDocument"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: TRANSLATE_STEP_TIMEOUT_MS,
      heartbeatTimeoutMs: TRANSLATE_STEP_TIMEOUT_MS,
      executeRetry: { ...shortRetry, totalDurationMs: 20 * HOUR_MS },
      executeFailure: ExecuteFailure.proceedTo(ReconcileUncertainCall),
    };
  }

  async execute(context: Context, job: JobAttempt): Promise<StepDecision> {
    const readStop = this.readStop;
    const stopped = await readStop(context.flowId);
    if (stopped) {
      if (context.attempt > 1) return goTo(ReconcileUncertainCall, job);
      return goTo(ReleaseAccountSlot, { ...job, outcome: { status: "stopped" } });
    }
    const outcome = await this.vendor.translate(job.document, context.cancellationSignal, context.attempt);
    return goTo(ReleaseAccountSlot, { ...job, outcome });
  }
}

// dex:group group-id:work group-label:"Translation"
// dex:explanation text:"Keep the account slot until any vendor call with an uncertain outcome must have answered."
class ReconcileUncertainCall implements Step<JobAttempt> {
  getStepType(): string { return "ReconcileUncertainCall"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(VENDOR_MAX_MS, "vendor-quiescence"));
  }

  execute(_context: Context, job: JobAttempt): StepDecision {
    return goTo(ReleaseAccountSlot, {
      ...job, outcome: { status: "failed", error: "Vendor result unavailable after retries" },
    });
  }
}

// dex:group group-id:finish group-label:"Settlement"
// dex:explanation text:"Withdraw the waiting entry or release the running permit exactly once."
class ReleaseAccountSlot implements Step<ReleaseAttempt> {
  constructor(private readonly client: () => Client, private readonly account: VendorAccountFlow) {}
  getStepType(): string { return "ReleaseAccountSlot"; }
  getStepOptions(): StepOptions {
    return { executeRetry: shortRetry, executeFailure: ExecuteFailure.proceedTo(ReleaseAccountSlot, { executeRetry: shortRetry }) };
  }

  waitFor(_context: Context, job: ReleaseAttempt): Wait {
    if (!job.delayMs) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(job.delayMs, "release-again"));
  }

  async execute(context: Context, job: ReleaseAttempt): Promise<StepDecision> {
    const ticket = ticketFor(job);
    try {
      context.cancellationSignal.throwIfAborted();
      const getClient = this.client;
      await getClient().invokeRPCWithOptions(this.account.release, job.document.account, ticket, {
        requestId: ticket + "/release",
      });
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
      return goTo(ReleaseAccountSlot, { ...job, delayMs: listDelayMs });
    }
    return goTo(RecordTranslationOutcome, job);
  }
}

// dex:group group-id:finish group-label:"Settlement"
// dex:explanation text:"Record the terminal outcome and leave the job available for operators."
class RecordTranslationOutcome implements Step<ReleaseAttempt> {
  getStepType(): string { return "RecordTranslationOutcome"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: controlLock, executeFailure: ExecuteFailure.proceedTo(RecordTranslationOutcome, { executeLockAttributes: controlLock }) };
  }

  execute(context: Context, job: ReleaseAttempt): StepDecision {
    const outcome = stopRequested.get(context) ? { status: "stopped" as const } : job.outcome;
    progress.set(context, { ...outcome, number: job.number });
    return deadEnd();
  }
}

export class TranslationJobFlow implements Flow<OfferAttempt> {
  private readonly seek: SeekAccountSlot;
  private readonly begin = new BeginTranslation();
  private readonly translate: TranslateDocument;
  private readonly reconcile = new ReconcileUncertainCall();
  private readonly release: ReleaseAccountSlot;
  private readonly record = new RecordTranslationOutcome();

  constructor(
    client: () => Client,
    account: VendorAccountFlow,
    vendor: Vendor,
    readStop: (flowId: string) => Promise<boolean | undefined>,
  ) {
    this.seek = new SeekAccountSlot(client, account);
    this.translate = new TranslateDocument(vendor, readStop);
    this.release = new ReleaseAccountSlot(client, account);
  }

  getFlowType(): string { return "TranslationJobFlow"; }
  getSteps(): StepList<OfferAttempt> {
    return StepList.startStep(this.seek).otherSteps(this.begin, this.translate, this.reconcile, this.release, this.record);
  }
  getPersistenceSchema() { return { attributes: [documentAttribute, progress, stopRequested] }; }

  @rpc({ outputCodec: booleanCodec, lockAttributes: controlLock })
  stop(context: Context): RPCResult<boolean> {
    const current = progress.get(context);
    if (!current || terminal(current.status)) return { output: false };
    stopRequested.set(context, true);
    return { output: true };
  }

  @rpc({ outputCodec: booleanCodec, lockAttributes: controlLock })
  retry(context: Context): RPCResult<boolean> {
    const current = progress.get(context);
    const document = documentAttribute.get(context);
    if (!document || !current || (current.status !== "stopped" && current.status !== "failed")) {
      return { output: false };
    }
    const number = current.number + 1;
    stopRequested.set(context, false);
    progress.set(context, { status: "awaiting_account", number });
    return {
      output: true,
      nextSteps: [StepMovement.of(SeekAccountSlot, { document, number, round: 0, delayMs: 0 })],
    };
  }
}

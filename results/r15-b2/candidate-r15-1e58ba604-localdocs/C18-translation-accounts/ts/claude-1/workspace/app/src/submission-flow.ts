import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, RpcLockConflictError, StepList, Timer, Wait,
  gracefulComplete, goTo,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { AccountFlow } from "./account-flow.js";
import { initialLedger } from "./account-flow.js";
import {
  accountFlowId, documentCodec, ledgerAttr, subDocAttr, subOffersAttr, subStatusAttr,
  subVendorJobAttr, trAttemptAttr, trVendorJobAttr, trackInputCodec,
  type Document, type TrackInput,
} from "./model.js";
import type { TranslationFlow } from "./translation-flow.js";

export interface SubmissionServices {
  readonly getClient: () => Client;
  readonly getAccountFlow: () => AccountFlow;
  readonly getTranslationFlow: () => TranslationFlow;
  readonly pollMs: number; // while the document is queued or translating
  readonly refusedRetryMs: number; // after the account refused the document
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FOREVER = { totalDurationMs: 30 * 24 * 3_600_000 };

type Seen =
  | { kind: "none" }
  | { kind: "running" }
  | { kind: "completed"; vendorJobId: string }
  | { kind: "failed" }
  | { kind: "stopped" };

// dex:group group-id:track group-label:"Track submission"
// dex:explanation text:"Offers the document to its account until accepted, then follows its translation to the end."
class TrackSubmission implements Step<TrackInput> {
  public readonly inputCodec = trackInputCodec;
  public constructor(private readonly services: SubmissionServices) {}

  public getStepType(): string {
    return "TrackSubmission";
  }

  public getStepOptions(): StepOptions {
    // A submitted document must never be lost: keep retrying instead of failing the Flow.
    return { executeRetry: FOREVER, waitForRetry: FOREVER };
  }

  public waitFor(_context: Context, input: TrackInput): Wait {
    if (input.delayMs <= 0) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(input.delayMs, "recheck"));
  }

  /** What became of this attempt's translation job, if it exists. */
  private async seeTranslation(doc: Document): Promise<Seen> {
    const client = this.services.getClient();
    try {
      const info = await client.describeFlow(doc.translationNumber);
      const [attempt, vendorJobId] = await client.getAttributes(doc.translationNumber, trAttemptAttr, trVendorJobAttr);
      if ((attempt ?? 0) !== doc.attempt) return { kind: "none" }; // a job of an earlier attempt
      if (info.status === "running") return { kind: "running" };
      if (info.status === "completed") return { kind: "completed", vendorJobId: vendorJobId ?? "" };
      return { kind: info.status === "failed" ? "failed" : "stopped" };
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { kind: "none" };
      throw error;
    }
  }

  /** Is the document on the books of its account's running run? */
  private async isAdmitted(doc: Document): Promise<boolean> {
    const client = this.services.getClient();
    try {
      const info = await client.describeFlow(accountFlowId(doc.account));
      if (info.status !== "running") return false;
      const [ledger] = await client.getAttributes(accountFlowId(doc.account), ledgerAttr);
      return !!ledger && doc.submissionNumber in ledger.known && !ledger.closed;
    } catch (error) {
      if (error instanceof FlowNotFoundError) return false;
      throw error;
    }
  }

  /** Offer the document; opens the account again when it was shut down. Returns true when accepted. */
  private async offer(doc: Document): Promise<boolean> {
    const client = this.services.getClient();
    const flowId = accountFlowId(doc.account);
    try {
      await client.startFlow(this.services.getAccountFlow(), flowId, { account: doc.account }, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        attributes: [initialLedger()],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    for (let tries = 0; tries < 5; tries++) {
      try {
        const result = await client.invokeRPC(this.services.getAccountFlow().admit, flowId, doc);
        return result.outcome === "accepted";
      } catch (error) {
        if (error instanceof RpcLockConflictError) {
          await sleep(100 + Math.random() * 300); // short lock; retry briefly
          continue;
        }
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) return false; // shutting down
        throw error;
      }
    }
    return false;
  }

  public async execute(context: Context, input: TrackInput): Promise<StepDecision> {
    const doc = input.doc;
    const poll = () => goTo(TrackSubmission, { doc, delayMs: this.services.pollMs });
    let seen = await this.seeTranslation(doc);
    if (seen.kind === "none" && !(await this.isAdmitted(doc))) {
      seen = await this.seeTranslation(doc); // it may have ended between the two reads
      if (seen.kind === "none") {
        const accepted = await this.offer(doc);
        subOffersAttr.set(context, (subOffersAttr.get(context) ?? 0) + 1);
        if (!accepted) {
          subStatusAttr.set(context, "waiting-for-account");
          return goTo(TrackSubmission, { doc, delayMs: this.services.refusedRetryMs });
        }
        subStatusAttr.set(context, "queued");
        return poll();
      }
    }
    switch (seen.kind) {
      case "completed":
        subStatusAttr.set(context, "translated");
        subVendorJobAttr.set(context, seen.vendorJobId);
        return gracefulComplete({ status: "translated", vendorJobId: seen.vendorJobId });
      case "failed":
        subStatusAttr.set(context, "failed");
        return gracefulComplete({ status: "failed" });
      case "stopped":
        subStatusAttr.set(context, "stopped");
        return gracefulComplete({ status: "stopped" });
      case "running":
        subStatusAttr.set(context, "translating");
        return poll();
      default:
        subStatusAttr.set(context, "queued"); // admitted, waiting for a free slot
        return poll();
    }
  }
}

/** One customer submission. Flow ID = submission number; lives until its translation ends. */
export class SubmissionFlow implements Flow<Document> {
  private readonly track: TrackSubmission;
  private readonly first: FirstOffer;

  public constructor(services: SubmissionServices) {
    this.track = new TrackSubmission(services);
    this.first = new FirstOffer();
  }

  public getFlowType(): string {
    return "TranslationSubmissionFlow";
  }

  public getSteps(): StepList<Document> {
    return StepList.startStep(this.first).otherSteps(this.track);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [subStatusAttr, subDocAttr, subOffersAttr, subVendorJobAttr] };
  }
}

// dex:group group-id:track group-label:"Track submission"
// dex:explanation text:"Records the submitted document and hands it to tracking."
class FirstOffer implements Step<Document> {
  public readonly inputCodec = documentCodec;
  public getStepType(): string {
    return "RecordSubmission";
  }
  public execute(context: Context, doc: Document): StepDecision {
    subDocAttr.set(context, doc);
    subStatusAttr.set(context, "queued");
    return goTo(TrackSubmission, { doc, delayMs: 0 });
  }
}

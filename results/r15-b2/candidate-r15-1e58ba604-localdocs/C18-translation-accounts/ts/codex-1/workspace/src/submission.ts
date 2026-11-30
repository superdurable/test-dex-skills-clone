import {
  type Client, type Context, DexServiceError, type Flow, type Step, type StepDecision, type StepOptions,
  Attribute, StepList, Timer, Wait, forceComplete, goTo, jsonCodec,
} from "@superdurable/dex";
import { type AccountFlow, accountFlowId, findChild, findRun, openAccount } from "./account.js";
import { controlPlaneRetry, type Job, type IntakeStatus, intakeJob, jobCodec } from "./model.js";
import type { TranslationFlow } from "./translation.js";

export const intakeStatus = new Attribute("intake-status", jsonCodec<IntakeStatus>());

// dex:group group-id:submission group-label:"Document submission"
// dex:explanation text:"Offer the durable submission to its assigned account without waiting for translation."
class SubmitDocument implements Step<Job> {
  readonly inputCodec = jobCodec;
  getStepType() { return "SubmitDocument"; }
  getStepOptions(): StepOptions { return { executeRetry: controlPlaneRetry }; }
  execute(_context: Context, job: Job): StepDecision {
    return goTo(OfferDocument, { job, delayMs: 0 });
  }
}

interface OfferInput { readonly job: Job; readonly delayMs: number; }
interface AwaitInput { readonly job: Job; readonly accountRunId: string; }

// dex:group group-id:submission group-label:"Document submission"
// dex:explanation text:"Reoffer deferred documents on a durable timer until the account accepts them."
class OfferDocument implements Step<OfferInput> {
  constructor(
    private readonly client: () => Client,
    private readonly account: AccountFlow,
    private readonly translation: TranslationFlow,
  ) {}

  getStepType() { return "OfferDocument"; }
  getStepOptions(): StepOptions {
    return { waitForFailure: "proceed", executeRetry: controlPlaneRetry };
  }

  waitFor(_context: Context, { delayMs }: OfferInput): Wait {
    return delayMs === 0 ? Wait.skipImmediately() : Wait.until(Timer.byDuration(delayMs));
  }

  async execute(context: Context, { job }: OfferInput): Promise<StepDecision> {
    const getClient = this.client;
    const client = getClient();
    try {
      const child = await findChild(client, this.translation, job);
      if (child.kind === "started") {
        intakeStatus.set(context, { status: "dispatched", runId: child.runId });
        return forceComplete({ translationNumber: job.translationNumber, runId: child.runId });
      }
      if (child.kind === "superseded") {
        intakeStatus.set(context, { status: "superseded" });
        return forceComplete({ translationNumber: job.translationNumber });
      }
      const accountRunId = await openAccount(client, this.account, job.account);
      const admission = await client.invokeRPC(this.account.admitDocument, accountFlowId(job.account), job.intakeId, accountRunId);
      if (admission === "accepted") {
        intakeStatus.set(context, { status: "admitted" });
        return goTo(AwaitDispatch, { job, accountRunId });
      }
      intakeStatus.set(context, { status: "deferred", reason: admission });
      return goTo(OfferDocument, { job, delayMs: 5_000 });
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
      // This includes a busy lock or a close or reopen between the read and the offer.
      intakeStatus.set(context, { status: "deferred", reason: "busy" });
      return goTo(OfferDocument, { job, delayMs: 2_000 });
    }
  }
}

// dex:group group-id:submission group-label:"Document submission"
// dex:explanation text:"Confirm that the account started the translation and resubmit if its intake closed first."
class AwaitDispatch implements Step<AwaitInput> {
  constructor(private readonly client: () => Client, private readonly translation: TranslationFlow) {}
  getStepType() { return "AwaitDispatch"; }
  getStepOptions(): StepOptions {
    return { waitForFailure: "proceed", executeRetry: controlPlaneRetry };
  }
  waitFor(): Wait { return Wait.until(Timer.byDuration(3_000)); }

  async execute(context: Context, input: AwaitInput): Promise<StepDecision> {
    const { job, accountRunId } = input;
    const getClient = this.client;
    const client = getClient();
    try {
      const child = await findChild(client, this.translation, job);
      if (child.kind === "started") {
        intakeStatus.set(context, { status: "dispatched", runId: child.runId });
        return forceComplete({ translationNumber: job.translationNumber, runId: child.runId });
      }
      if (child.kind === "superseded") {
        intakeStatus.set(context, { status: "superseded" });
        return forceComplete({ translationNumber: job.translationNumber });
      }
      const latest = await findRun(client, accountFlowId(job.account));
      if (!latest || latest.runId !== accountRunId || latest.status !== "running") {
        intakeStatus.set(context, { status: "offering" });
        return goTo(OfferDocument, { job, delayMs: 0 });
      }
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
    }
    return goTo(AwaitDispatch, input);
  }
}

export class SubmissionFlow implements Flow<Job> {
  private readonly submit = new SubmitDocument();
  private readonly offer: OfferDocument;
  private readonly awaitDispatch: AwaitDispatch;

  constructor(client: () => Client, account: AccountFlow, translation: TranslationFlow) {
    this.offer = new OfferDocument(client, account, translation);
    this.awaitDispatch = new AwaitDispatch(client, translation);
  }

  getFlowType() { return "DocumentSubmission"; }
  getSteps() { return StepList.startStep(this.submit).otherSteps(this.offer, this.awaitDispatch); }
  getPersistenceSchema() { return { attributes: [intakeJob, intakeStatus] }; }
}

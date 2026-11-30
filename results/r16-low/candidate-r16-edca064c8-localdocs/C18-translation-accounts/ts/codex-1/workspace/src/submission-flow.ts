import {
  Attribute, ExecuteFailure, FlowAlreadyStartedError, IdReusePolicy, StepList, Timer, Wait,
  forceComplete, goTo,
  voidCodec, type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { initialJobAttributes, jobOrder, type TranslationJobFlow } from "./job-flow.js";
import { orderCodec, type TranslationOrder } from "./model.js";

export const submissionOrder = new Attribute("document", orderCodec);

// dex:group group-id:submission group-label:"Submit document"
// dex:explanation text:"Start the separately tracked translation job using the submission's stable identities."
class StartTranslationJob implements Step<void> {
  public readonly inputCodec = voidCodec;
  constructor(private readonly client: () => Client, private readonly job: TranslationJobFlow) {}
  getStepType(): string { return "StartTranslationJob"; }
  getStepOptions(): StepOptions {
    return {
      executeRetry: { maximumAttempts: 3, totalDurationMs: 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryJobStart),
    };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const order = submissionOrder.get(context)!;
    const getClient = this.client;
    const client = getClient();
    try {
      await client.startFlow(this.job, order.translation_number, undefined, {
        requestId: order.submission_number,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: initialJobAttributes(order),
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const [existing] = await client.getAttributes(order.translation_number, jobOrder);
      if (existing?.submission_number !== order.submission_number) throw error;
    }
    return forceComplete({ translation_number: order.translation_number });
  }
}

// dex:group group-id:submission group-label:"Submit document"
// dex:explanation text:"Keep retrying the durable handoff if the translation job could not be started."
class RetryJobStart implements Step<void> {
  public readonly inputCodec = voidCodec;
  getStepType(): string { return "RetryJobStart"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(10_000)); }
  execute(): StepDecision { return goTo(StartTranslationJob, undefined); }
}

export class TranslationSubmissionFlow implements Flow<void> {
  private readonly startTranslationJob: StartTranslationJob;
  private readonly retryJobStart = new RetryJobStart();

  constructor(client: () => Client, job: TranslationJobFlow) {
    this.startTranslationJob = new StartTranslationJob(client, job);
  }

  getFlowType(): string { return "TranslationSubmissionFlow"; }
  getSteps(): StepList<void> {
    return StepList.startStep(this.startTranslationJob).otherSteps(this.retryJobStart);
  }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [submissionOrder] }; }
}

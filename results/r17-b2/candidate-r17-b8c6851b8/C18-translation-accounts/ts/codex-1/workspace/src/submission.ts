import {
  Attribute, DexServiceError, ExecuteFailure, StepList, Timer, Wait, forceComplete, goTo, jsonCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { VendorAccount } from "./account.js";
import { accountFlowId, type SubmissionRequest, type SubmissionState, type Ticket } from "./model.js";

export const submissionState = new Attribute("submission", jsonCodec<SubmissionState>());

// dex:group group-id:admission group-label:"Obtain account admission"
// dex:explanation text:"Offer the submission to its fixed account and durably retry a refused offer."
class OfferToAccount implements Step<SubmissionRequest> {
  constructor(private readonly clientProvider: () => Client, private readonly account: VendorAccount) {}

  getStepType(): string { return "OfferToAccount"; }
  getStepOptions(): StepOptions {
    return {
      waitForFailure: "proceed",
      executeFailure: ExecuteFailure.proceedTo(OfferToAccount, { waitForFailure: "proceed" }),
    };
  }

  waitFor(context: Context): Wait {
    const age = Date.now() - context.flowStartedAt.getTime();
    const delay = age < 30_000 ? 3_000 : age < 5 * 60_000 ? 15_000 : 60_000;
    const jitter = parseInt(context.runId.slice(-2), 16) % (delay / 1_000);
    return Wait.until(Timer.byDuration(delay + 1_000 * jitter, "offer-to-account"));
  }

  async execute(context: Context, document: SubmissionRequest): Promise<StepDecision> {
    const ticket: Ticket = {
      ...document,
      ticketId: context.runId,
      intakeRequestId: context.flowId,
      submittedAt: context.flowStartedAt.getTime(),
    };
    try {
      const clientProvider = this.clientProvider;
      const accepted = await clientProvider().invokeRPCWithOptions(
        this.account.admit, accountFlowId(document.account), ticket,
        { requestId: `admit:${context.runId}:${context.stepExecutionId}` },
      );
      if (accepted) {
        submissionState.set(context, { request: document, admitted: true });
        return forceComplete({ account: document.account, translationNumber: document.translationNumber });
      }
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
    }
    return goTo(OfferToAccount, document);
  }
}

export class TranslationSubmission implements Flow<SubmissionRequest> {
  private readonly offer: OfferToAccount;

  constructor(getClient: () => Client, account: VendorAccount) {
    this.offer = new OfferToAccount(getClient, account);
  }

  getFlowType(): string { return "TranslationSubmission"; }
  getSteps(): StepList<SubmissionRequest> { return StepList.startStep(this.offer); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [submissionState] }; }
}

import {
  IdReusePolicy, RpcLockConflictError, StepList, Timer, Wait, goTo, gracefulComplete,
  type Context, type Flow, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { OFFER_RETRY_MS, accountFlowId, requestCodec, type Services, type TranslationRequest } from "./domain.js";
import { jsonCodec } from "@superdurable/dex";

interface OfferInput { readonly request: TranslationRequest; readonly round: number }
const offerCodec = jsonCodec<OfferInput>();

/**
 * Offers the document to its account until the account accepts it. A refusal (waiting list full, account
 * closing, busy, unreachable) is a normal loop with a durable Timer, never a failure, so no document is lost
 * and the offering survives restarts of our servers.
 */
class OfferToAccount implements Step<OfferInput> {
  public readonly inputCodec = offerCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "OfferToAccount"; }
  public getStepOptions(): StepOptions { return { executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 60_000 } }; }

  public waitFor(_context: Context, input: OfferInput): Wait {
    return input.round === 0 ? Wait.skipImmediately() : Wait.until(Timer.byDuration(OFFER_RETRY_MS + Math.floor(Math.random() * OFFER_RETRY_MS), "offer-retry"));
  }

  public async execute(_context: Context, input: OfferInput): Promise<StepDecision> {
    const { client, accountFlow } = { client: this.services.client(), accountFlow: this.services.accountFlow() };
    const accountId = accountFlowId(input.request.account);
    let answer = "unreachable";
    try {
      // Open the account when it is closed (a document sent to a closed account opens it again).
      try {
        await client.startFlow(accountFlow, accountId, input.request.account, { idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING });
      } catch {
        // already running (possibly closing): the admission answer below decides
      }
      // Many documents contend for the account's admission lock: a lock conflict is "busy", so retry shortly.
      for (let attempt = 0; ; attempt++) {
        try {
          answer = await client.invokeRPC(accountFlow.admitDocument, accountId, input.request);
          break;
        } catch (error) {
          if (!(error instanceof RpcLockConflictError) || attempt >= 10) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 250 * (attempt + 1)));
        }
      }
    } catch (error) {
      console.warn(`offer ${input.request.submissionNumber} round ${input.round}:`, (error as Error).message);
    }
    if (answer === "accepted") return gracefulComplete(input.request.account);
    return goTo(this as unknown as Step<OfferInput>, { request: input.request, round: input.round + 1 });
  }
}

/** One accepted submission. Flow ID = submission number (or `<number>.r<n>` after an account handed it back). */
export class SubmissionFlow implements Flow<TranslationRequest> {
  private readonly offer: OfferToAccount;
  public constructor(services: Services) { this.offer = new OfferToAccount(services); }
  public getFlowType(): string { return "SubmissionFlow"; }
  public getSteps(): StepList<TranslationRequest> { return StepList.startStep(new StartOffer(this.offer)).otherSteps(this.offer); }
}

class StartOffer implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public constructor(private readonly offer: OfferToAccount) {}
  public getStepType(): string { return "StartOffer"; }
  public execute(_context: Context, request: TranslationRequest): StepDecision {
    return goTo(this.offer, { request, round: 0 } as OfferInput);
  }
}

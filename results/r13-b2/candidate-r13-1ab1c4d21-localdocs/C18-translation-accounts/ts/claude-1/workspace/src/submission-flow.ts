import {
  Attribute, Channel, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  RpcLockConflictError, StepList, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec,
  IdReusePolicy,
  type Client, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  RETRY_OFFER_SECONDS, accountFlowId, accountIndexForCustomer,
  type QueuedRequest, type TranslationRequest,
} from "./model.js";
import type { AccountFlow, AccountInput } from "./account-flow.js";

const DAY = 86_400_000;
const FOREVER_RETRY = { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 3650 * DAY };

export interface SubmissionInput {
  readonly request: TranslationRequest;
  readonly attempt: number;
}

export interface Outcome {
  readonly attempt: number;
  readonly kind: "started" | "bounced";
}

export const submissionRequest = new Attribute("submission-request", jsonCodec<TranslationRequest>());
export const submissionStage = new Attribute("submission-stage", stringCodec);
const outcomes = new Channel("submission-outcomes", jsonCodec<Outcome>());
const inputCodec = jsonCodec<SubmissionInput>();

function isRefusal(error: unknown): boolean {
  return (
    error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError ||
    error instanceof FlowClosingError || error instanceof RpcLockConflictError
  );
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Offers the document to its customer's vendor account, opening the account when needed."
class Offer implements Step<SubmissionInput> {
  public readonly inputCodec = inputCodec;

  public constructor(
    private readonly client: () => Client,
    private readonly account: () => AccountFlow,
  ) {}

  public getStepType(): string {
    return "Offer";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER_RETRY };
  }

  public async execute(context: Context, input: SubmissionInput): Promise<StepDecision> {
    const client = this.client();
    const account = this.account();
    const index = accountIndexForCustomer(input.request.customerId);
    const accountId = accountFlowId(index);
    const ticket = `${input.request.number}:${context.runId}:${input.attempt}`;
    const queued: QueuedRequest = { request: input.request, ticket, accountIndex: index };
    const admit = () => client.invokeRPCWithOptions(account.admitRequest, accountId, queued, { requestId: `admit:${ticket}` });
    let answer: string;
    try {
      try {
        answer = await admit();
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
        // No open run for this account: sending a document opens it again.
        const startInput: AccountInput = { accountIndex: index };
        try {
          await client.startFlow(account, accountId, startInput, { idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING });
        } catch (startError) {
          if (!(startError instanceof FlowAlreadyStartedError)) throw startError;
        }
        answer = await admit();
      }
    } catch (error) {
      if (!isRefusal(error)) throw error;
      answer = "refused";
    }
    if (answer === "accepted") {
      submissionStage.set(context, "waiting-for-account");
      return goTo(AwaitStart, input);
    }
    submissionStage.set(context, "refused-will-retry");
    return goTo(OfferLater, { request: input.request, attempt: input.attempt + 1 });
  }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Waits before offering the document again after a refusal or a returned document."
class OfferLater implements Step<SubmissionInput> {
  public readonly inputCodec = inputCodec;

  public getStepType(): string {
    return "OfferLater";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(RETRY_OFFER_SECONDS * 1000, "offer-again"));
  }

  public execute(_context: Context, input: SubmissionInput): StepDecision {
    return goTo(Offer, input);
  }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Holds the document until its account starts translating it, or hands it back."
class AwaitStart implements Step<SubmissionInput> {
  public readonly inputCodec = inputCodec;

  public getStepType(): string {
    return "AwaitStart";
  }

  public waitFor(): Wait {
    return Wait.until(outcomes.forOne());
  }

  public execute(context: Context, input: SubmissionInput): StepDecision {
    const [outcome] = outcomes.results(context).filter((o) => o.attempt === input.attempt);
    if (outcome === undefined) return goTo(AwaitStart, input); // stale message from an older offer
    if (outcome.kind === "started") {
      submissionStage.set(context, "started");
      return gracefulComplete("started");
    }
    submissionStage.set(context, "returned-will-retry");
    return goTo(OfferLater, { request: input.request, attempt: input.attempt + 1 });
  }
}

/**
 * Owns one submitted document until its account has started the translation.
 * Never gives up: refused or returned documents are offered again, durably.
 */
export class SubmissionFlow implements Flow<SubmissionInput> {
  private readonly offer: Offer;
  private readonly offerLater = new OfferLater();
  private readonly awaitStart = new AwaitStart();

  public constructor(client: () => Client, account: () => AccountFlow) {
    this.offer = new Offer(client, account);
  }

  public getFlowType(): string {
    return "SubmissionFlow";
  }

  public getSteps(): StepList<SubmissionInput> {
    return StepList.startStep(this.offer).otherSteps(this.offerLater, this.awaitStart);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [submissionRequest, submissionStage], channels: [outcomes] };
  }

  public reportOutcome(context: Context, outcome: Outcome): void {
    outcomes.publish(context, outcome);
  }
}

declareRPCMethod(SubmissionFlow, "reportOutcome", { inputCodec: jsonCodec<Outcome>() });

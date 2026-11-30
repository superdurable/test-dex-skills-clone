import { createHash } from "node:crypto";
import {
  FlowAlreadyStartedError, IdReusePolicy, RpcLockConflictError, InitialAttribute, StepList, Timer, Wait, gracefulComplete, goTo, jsonCodec,
  type Client, type Context, type Flow, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { MAX_RUNNING, accountFlowId, requestCodec, type TranslationRequest } from "./common.js";
import { intakeClosed, slots, type AccountFlow } from "./account-flow.js";

interface Offering {
  readonly request: TranslationRequest;
  /** Counts refusals. A new RPC request ID per refusal; unknown outcomes repeat the same one. */
  readonly attempt: number;
  /** The last offer ended with an unknown outcome (busy lock, Server hiccup): retry soon. */
  readonly soon?: boolean;
}
const offeringCodec = jsonCodec<Offering>({ typeName: "Offering" });
const RETRY_PAUSE_MS = 20_000;
const NEVER_GIVE_UP = { totalDurationMs: 365 * 86_400_000 };

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Offers the document to its vendor account; a refusal or an error is tried again later."
class Offer implements Step<Offering> {
  public readonly inputCodec = offeringCodec;
  public constructor(private readonly client: () => Client, private readonly account: () => AccountFlow) {}
  public getStepType(): string { return "Offer"; }
  public getStepOptions(): StepOptions { return { executeRetry: NEVER_GIVE_UP }; }

  public async execute(_context: Context, offering: Offering): Promise<StepDecision> {
    const { request, attempt } = offering;
    const flowId = accountFlowId(request.account);
    let outcome: string;
    try {
      try {
        await this.client().startFlow(this.account(), flowId, request.account, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING, // an account that shut down opens again
          attributes: [
            InitialAttribute.of(intakeClosed, false),
            InitialAttribute.of(slots, Object.fromEntries(Array.from({ length: MAX_RUNNING }, (_, i) => [String(i), "idle" as const]))),
          ],
        });
      } catch (error: unknown) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error; // already running: fine
      }
      outcome = await this.admit(request, attempt, flowId);
    } catch (error: unknown) {
      console.error(`offer ${request.number} to ${request.account} failed:`, error instanceof Error ? `${error.name}: ${error.message}` : error);
      // Unknown outcome (account closing, lock busy, Server hiccup): repeat the same attempt.
      return goTo(Pause, { request, attempt, soon: true });
    }
    if (outcome === "accepted") return gracefulComplete(request.number);
    return goTo(Pause, { request, attempt: attempt + 1 }); // refused: the account is full
  }

  /** A lock conflict means the RPC did not run, so repeating it with the same request ID is safe. */
  private async admit(request: TranslationRequest, attempt: number, flowId: string): Promise<string> {
    const requestId = `admit-${request.number}-${request.generation}-${attempt}`;
    const call = async (rpc: AccountFlow["admit"], id: string): Promise<string> => {
      for (let tries = 1; ; tries++) {
        try {
          return await this.client().invokeRPCWithOptions(rpc, flowId, request, { requestId: id });
        } catch (error: unknown) {
          if (!(error instanceof RpcLockConflictError) || tries >= 30) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 900));
        }
      }
    };
    const outcome = await call(this.account().admit, requestId);
    return outcome === "closed" ? call(this.account().reopenAndAdmit, `${requestId}-reopen`) : outcome;
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Waits a while before the document is offered again."
class Pause implements Step<Offering> {
  public readonly inputCodec = offeringCodec;
  public getStepType(): string { return "Pause"; }
  public waitFor(_context: Context, offering: Offering): Wait {
    // A busy lock clears in moments; spread the retries so a burst of documents does not collide again.
    const jitter = createHash("sha1").update(offering.request.number).digest().readUInt16BE(0) % 4;
    return Wait.until(Timer.byDuration(offering.soon ? 1000 * (1 + jitter) : RETRY_PAUSE_MS));
  }
  public execute(_context: Context, offering: Offering): StepDecision {
    return goTo(Offer, offering);
  }
}

/** Owns a submitted document until an account accepted it, so it is never lost. */
export class SubmissionFlow implements Flow<TranslationRequest> {
  private readonly start: Start;
  private readonly offer: Offer;
  private readonly pause = new Pause();

  public constructor(client: () => Client, account: () => AccountFlow) {
    this.offer = new Offer(client, account);
    this.start = new Start();
  }

  public getFlowType(): string { return "SubmissionFlow"; }

  public getSteps(): StepList<TranslationRequest> {
    return StepList.startStep(this.start).otherSteps(this.offer, this.pause);
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Takes the submitted document and begins offering it."
class Start implements Step<TranslationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "Start"; }
  public execute(_context: Context, request: TranslationRequest): StepDecision {
    return goTo(Offer, { request, attempt: 0 });
  }
}

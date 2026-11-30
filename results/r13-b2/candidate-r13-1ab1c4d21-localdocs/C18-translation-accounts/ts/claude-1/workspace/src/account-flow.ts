import {
  Attribute, Channel, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, StepList, StepMovement, Timer, Wait, declareRPCMethod, booleanCodec, deadEnd, doubleCodec,
  goTo, goToMany, gracefulComplete, jsonCodec, stringCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT, submissionFlowId,
  type AccountStatus, type QueuedRequest,
} from "./model.js";
import type { TranslationFlow } from "./translation-flow.js";
import { translationRequestAttr } from "./translation-flow.js";
import type { SubmissionFlow } from "./submission-flow.js";

const DAY = 86_400_000;
const FOREVER_RETRY = { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 3650 * DAY };

export interface AccountInput {
  readonly accountIndex: number;
}
interface WorkerInput {
  readonly slot: number;
}
interface RunInput {
  readonly slot: number;
  readonly queued: QueuedRequest;
}
interface PollInput {
  readonly slot: number;
  readonly number: string;
}
interface BounceInput {
  readonly slot: number;
  readonly queued: readonly QueuedRequest[];
  readonly retire: boolean;
}

// Locked attribute: serializes admission, start of translations and the intake close.
export const intakeClosed = new Attribute("intake-closed", booleanCodec);
export const runningCount = new Attribute("running-count", doubleCodec);
export const activeWorkers = new Attribute("active-workers", doubleCodec);
export const cancelledNumbers = new Attribute("cancelled-numbers", jsonCodec<string[]>());
const requests = new Channel("requests", jsonCodec<QueuedRequest>());
const wake = new Channel("wake", stringCodec);

const accountInputCodec = jsonCodec<AccountInput>();
const workerCodec = jsonCodec<WorkerInput>();
const runCodec = jsonCodec<RunInput>();
const pollCodec = jsonCodec<PollInput>();
const bounceCodec = jsonCodec<BounceInput>();

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Opens the account and starts its fixed pool of translation slots."
class OpenAccount implements Step<AccountInput> {
  public readonly inputCodec = accountInputCodec;

  public getStepType(): string {
    return "OpenAccount";
  }

  public execute(context: Context, _input: AccountInput): StepDecision {
    intakeClosed.set(context, false);
    runningCount.set(context, 0);
    activeWorkers.set(context, MAX_RUNNING_PER_ACCOUNT);
    cancelledNumbers.set(context, []);
    const slots = Array.from({ length: MAX_RUNNING_PER_ACCOUNT }, (_, slot) => StepMovement.of(TakeRequest, { slot }));
    return goToMany(...slots);
  }
}

// dex:group group-id:slot group-label:"Translation slot"
// dex:explanation text:"A slot takes the next waiting document and starts it unless intake is closed."
class TakeRequest implements Step<WorkerInput> {
  public readonly inputCodec = workerCodec;

  public getStepType(): string {
    return "TakeRequest";
  }

  public waitFor(): Wait {
    return Wait.anyOf(requests.forOne(), wake.forOne());
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [intakeClosed.lock()] };
  }

  public execute(context: Context, input: WorkerInput): StepDecision {
    const [queued] = requests.results(context);
    if (queued === undefined) {
      return goTo(RetireSlot, input); // woken by the intake close
    }
    if (intakeClosed.get(context)) {
      // No new translation starts: give the document back to its submission.
      return goTo(ReturnRequests, { slot: input.slot, queued: [queued], retire: false });
    }
    const cancelled = cancelledNumbers.get(context) ?? [];
    if (cancelled.includes(queued.request.number)) {
      cancelledNumbers.set(context, cancelled.filter((n) => n !== queued.request.number));
      return goTo(TakeRequest, input);
    }
    runningCount.set(context, (runningCount.get(context) ?? 0) + 1);
    return goTo(StartTranslation, { slot: input.slot, queued });
  }
}

// dex:group group-id:slot group-label:"Translation slot"
// dex:explanation text:"Starts the document's translation job and tells its submission that it started."
class StartTranslation implements Step<RunInput> {
  public readonly inputCodec = runCodec;

  public constructor(
    private readonly client: () => Client,
    private readonly translation: () => TranslationFlow,
    private readonly submission: () => SubmissionFlow,
  ) {}

  public getStepType(): string {
    return "StartTranslation";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER_RETRY };
  }

  public async execute(_context: Context, input: RunInput): Promise<StepDecision> {
    const client = this.client();
    const { request, ticket } = input.queued;
    try {
      await client.startFlow(this.translation(), request.number, request, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
        requestId: `translation:${ticket}`,
        ignoreAlreadyStarted: true,
        attributes: [{ attribute: translationRequestAttr, value: request }],
      });
    } catch (error) {
      // Already translated (or running from an earlier ticket): follow that job.
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    await reportOutcome(client, this.submission(), input.queued, "started");
    return goTo(AwaitTranslation, { slot: input.slot, number: request.number });
  }
}

// dex:group group-id:slot group-label:"Translation slot"
// dex:explanation text:"Checks every 30 seconds whether the translation job has closed; the slot stays busy until then."
class AwaitTranslation implements Step<PollInput> {
  public readonly inputCodec = pollCodec;

  public constructor(private readonly client: () => Client) {}

  public getStepType(): string {
    return "AwaitTranslation";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(30_000, "poll-translation"));
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER_RETRY };
  }

  public async execute(_context: Context, input: PollInput): Promise<StepDecision> {
    let status: string | undefined;
    try {
      status = (await this.client().describeFlow(input.number)).status;
    } catch (error) {
      if (!(error instanceof FlowNotFoundError) && !(error instanceof FlowNotActiveOrNotFoundError)) throw error;
    }
    return status === "running" ? goTo(AwaitTranslation, input) : goTo(FinishTranslation, { slot: input.slot });
  }
}

async function reportOutcome(client: Client, submission: SubmissionFlow, queued: QueuedRequest, kind: "started" | "bounced"): Promise<void> {
  const attempt = Number(queued.ticket.slice(queued.ticket.lastIndexOf(":") + 1));
  try {
    await client.invokeRPCWithOptions(submission.reportOutcome, submissionFlowId(queued.request.number), { attempt, kind }, {
      requestId: `${kind}:${queued.ticket}`,
    });
  } catch (error) {
    // The submission is gone (stopped by an operator): nothing to tell.
    if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError) && !(error instanceof FlowClosingError)) {
      throw error;
    }
  }
}

// dex:group group-id:slot group-label:"Translation slot"
// dex:explanation text:"Frees the slot after the translation job closed."
class FinishTranslation implements Step<WorkerInput> {
  public readonly inputCodec = workerCodec;

  public getStepType(): string {
    return "FinishTranslation";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [intakeClosed.lock()] };
  }

  public execute(context: Context, input: WorkerInput): StepDecision {
    runningCount.set(context, Math.max(0, (runningCount.get(context) ?? 0) - 1));
    return goTo(TakeRequest, input);
  }
}

// dex:group group-id:close group-label:"Closing"
// dex:explanation text:"After the intake close, collects every document still waiting so it can be handed back."
class RetireSlot implements Step<WorkerInput> {
  public readonly inputCodec = workerCodec;

  public getStepType(): string {
    return "RetireSlot";
  }

  public waitFor(): Wait {
    return Wait.until(requests.atMost(MAX_WAITING_PER_ACCOUNT));
  }

  public execute(context: Context, input: WorkerInput): StepDecision {
    return goTo(ReturnRequests, { slot: input.slot, queued: requests.results(context), retire: true });
  }
}

// dex:group group-id:close group-label:"Closing"
// dex:explanation text:"Tells each submission its document was not started so it is offered again later."
class ReturnRequests implements Step<BounceInput> {
  public readonly inputCodec = bounceCodec;

  public constructor(
    private readonly client: () => Client,
    private readonly submission: () => SubmissionFlow,
  ) {}

  public getStepType(): string {
    return "ReturnRequests";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER_RETRY };
  }

  public async execute(_context: Context, input: BounceInput): Promise<StepDecision> {
    for (const queued of input.queued) {
      await reportOutcome(this.client(), this.submission(), queued, "bounced");
    }
    return input.retire ? goTo(SlotDone, { slot: input.slot }) : goTo(TakeRequest, { slot: input.slot });
  }
}

// dex:group group-id:close group-label:"Closing"
// dex:explanation text:"The last slot to finish shuts the account down."
class SlotDone implements Step<WorkerInput> {
  public readonly inputCodec = workerCodec;

  public getStepType(): string {
    return "SlotDone";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [activeWorkers.lock()] };
  }

  public execute(context: Context, _input: WorkerInput): StepDecision {
    const left = (activeWorkers.get(context) ?? 1) - 1;
    activeWorkers.set(context, left);
    return left <= 0 ? gracefulComplete("account closed") : deadEnd();
  }
}

/**
 * One long-lived Flow per vendor account (25 slots, 500 waiting). It shuts down after its intake is
 * closed and the running translations finish; the next document sent to the account starts a new run.
 */
export class AccountFlow implements Flow<AccountInput> {
  private readonly open = new OpenAccount();
  private readonly take = new TakeRequest();
  private readonly run: StartTranslation;
  private readonly await: AwaitTranslation;
  private readonly finish = new FinishTranslation();
  private readonly retire = new RetireSlot();
  private readonly giveBack: ReturnRequests;
  private readonly done = new SlotDone();

  public constructor(client: () => Client, translation: () => TranslationFlow, submission: () => SubmissionFlow) {
    this.run = new StartTranslation(client, translation, submission);
    this.await = new AwaitTranslation(client);
    this.giveBack = new ReturnRequests(client, submission);
  }

  public getFlowType(): string {
    return "TranslationAccountFlow";
  }

  public getSteps(): StepList<AccountInput> {
    return StepList.startStep(this.open).otherSteps(this.take, this.run, this.await, this.finish, this.retire, this.giveBack, this.done);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [intakeClosed, runningCount, activeWorkers, cancelledNumbers], channels: [requests, wake] };
  }

  public admitRequest(context: Context, queued: QueuedRequest): RPCResult<string> {
    if (intakeClosed.get(context) || requests.size(context) >= MAX_WAITING_PER_ACCOUNT) {
      return { output: "refused" };
    }
    requests.publish(context, queued);
    return { output: "accepted" };
  }

  public closeIntake(context: Context): RPCResult<boolean> {
    if (intakeClosed.get(context)) return { output: false };
    intakeClosed.set(context, true);
    for (let slot = 0; slot < MAX_RUNNING_PER_ACCOUNT; slot++) wake.publish(context, "close");
    return { output: true };
  }

  public cancelRequest(context: Context, number: string): void {
    const cancelled = cancelledNumbers.get(context) ?? [];
    if (!cancelled.includes(number)) cancelledNumbers.set(context, [...cancelled, number]);
  }

  public getAccountStatus(context: Context): RPCResult<AccountStatus> {
    return {
      output: {
        account: "",
        waiting: requests.size(context),
        running: runningCount.get(context) ?? 0,
        intakeClosed: intakeClosed.get(context) ?? false,
        active: true,
      },
    };
  }
}

const lock = { lockAttributes: [intakeClosed.lock()] };
declareRPCMethod(AccountFlow, "admitRequest", { inputCodec: jsonCodec<QueuedRequest>(), outputCodec: stringCodec, ...lock });
declareRPCMethod(AccountFlow, "closeIntake", { outputCodec: booleanCodec, ...lock });
declareRPCMethod(AccountFlow, "cancelRequest", { inputCodec: stringCodec, ...lock });
declareRPCMethod(AccountFlow, "getAccountStatus", { outputCodec: jsonCodec<AccountStatus>() });

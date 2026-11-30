import {
  Attribute, Channel, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, StepList, StepMovement, Wait, Timer, booleanCodec, declareRPCMethod,
  deadEnd, forceComplete, goTo, goToMany, jsonCodec, stringCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { MAX_RUNNING, MAX_WAITING, requestCodec, type TranslationRequest } from "./common.js";
import { translationRequest, type TranslationFlow } from "./translation-flow.js";

/** "idle": a Take Step waits for a document. "busy": the slot translates one. Absent: no Step for it. */
type Slots = Record<string, "idle" | "busy">;

export const intakeClosed = new Attribute("intake-closed", booleanCodec);
export const slots = new Attribute("slots", jsonCodec<Slots>({ typeName: "Slots" }));
export const waiting = new Channel("waiting-documents", requestCodec);

export interface AccountState {
  readonly closed: boolean;
  readonly waiting: number;
  readonly running: number;
}

interface SlotInput { readonly slot: number }
interface RunInput { readonly slot: number; readonly request: TranslationRequest }
const slotCodec = jsonCodec<SlotInput>({ typeName: "SlotInput" });
const runCodec = jsonCodec<RunInput>({ typeName: "RunInput" });

const DAY_MS = 86_400_000;
// Two locks keep admissions from starving the Steps. stateLock covers the slots and the closed flag
// (Take, Release, Finalize and the RPCs that change them). admissionLock serializes the waiting-list
// limit check among admissions; it does not involve the Steps, whose only effect on that check is
// to shrink the waiting list.
export const admission = new Attribute("admission", booleanCodec);
const stateLock = intakeClosed.lock();
const admissionLock = admission.lock();
const NEVER_GIVE_UP = { totalDurationMs: 365 * DAY_MS };
const POLL_MS = 10_000;

const countBusy = (state: Slots) => Object.values(state).filter((s) => s === "busy").length;

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Starts one Take Step per translation slot of the account."
class OpenAccount implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "OpenAccount"; }
  public execute(_context: Context, _account: string): StepDecision {
    return goToMany(...Array.from({ length: MAX_RUNNING }, (_, slot) => StepMovement.of(Take, { slot })));
  }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"A free slot takes the next waiting document, unless the intake is closed."
class Take implements Step<SlotInput> {
  public readonly inputCodec = slotCodec;
  public getStepType(): string { return "Take"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [stateLock], executeRetry: NEVER_GIVE_UP };
  }
  public waitFor(_context: Context, _input: SlotInput): Wait {
    return Wait.until(waiting.forOne());
  }
  public execute(context: Context, input: SlotInput): StepDecision {
    const [request] = waiting.results(context);
    if (request === undefined) return deadEnd();
    if (intakeClosed.get(context)) {
      // The close RPC cancels idle Take Steps; this only guards a race. Give the document back.
      waiting.publish(context, request);
      return deadEnd();
    }
    const state = { ...(slots.get(context) ?? {}) };
    state[String(input.slot)] = "busy";
    slots.set(context, state);
    return goTo(Run, { slot: input.slot, request });
  }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Starts the translation job of the document under its translation number."
class Run implements Step<RunInput> {
  public readonly inputCodec = runCodec;
  public constructor(
    private readonly client: () => Client,
    private readonly translation: () => TranslationFlow,
  ) {}
  public getStepType(): string { return "Run"; }
  public getStepOptions(): StepOptions {
    return { executeRetry: NEVER_GIVE_UP, executeFailure: { step: Release } };
  }
  public async execute(_context: Context, input: RunInput): Promise<StepDecision> {
    const { request } = input;
    try {
      await this.client().startFlow(this.translation(), request.number, request, {
        requestId: `${request.number}#${request.generation}`,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(translationRequest, request)],
        idReusePolicy: IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
      });
    } catch (error: unknown) {
      // A job that already ran (a repeated offer) is not started again; Await reads its status.
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    return goTo(Await, input);
  }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Keeps the slot while the translation job runs, however it ends."
class Await implements Step<RunInput> {
  public readonly inputCodec = runCodec;
  public constructor(private readonly client: () => Client) {}
  public getStepType(): string { return "Await"; }
  public getStepOptions(): StepOptions {
    return { executeRetry: NEVER_GIVE_UP, executeFailure: { step: Release } };
  }
  public waitFor(_context: Context, _input: RunInput): Wait {
    return Wait.until(Timer.byDuration(POLL_MS));
  }
  public async execute(_context: Context, input: RunInput): Promise<StepDecision> {
    try {
      const info = await this.client().describeFlow(input.request.number);
      return info.status === "running" ? goTo(Await, input) : goTo(Release, input);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return goTo(Release, input);
      throw error;
    }
  }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Frees the slot; takes the next document, or shuts the account down after a close."
class Release implements Step<RunInput> {
  public readonly inputCodec = runCodec;
  public getStepType(): string { return "Release"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [stateLock], executeRetry: NEVER_GIVE_UP };
  }
  public execute(context: Context, input: RunInput): StepDecision {
    const state = { ...(slots.get(context) ?? {}) };
    if (!intakeClosed.get(context)) {
      state[String(input.slot)] = "idle";
      slots.set(context, state);
      return goTo(Take, { slot: input.slot });
    }
    delete state[String(input.slot)];
    slots.set(context, state);
    if (countBusy(state) === 0 && waiting.size(context) === 0) return forceComplete("shut down");
    return deadEnd(); // documents still wait: the account stays until a document reopens it
  }
}

// dex:group group-id:account group-label:"Account"
// dex:explanation text:"Shuts the account down after a close when nothing runs and nothing waits."
class Finalize implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "Finalize"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [stateLock], executeRetry: NEVER_GIVE_UP };
  }
  public execute(context: Context, _input: string): StepDecision {
    const state = slots.get(context) ?? {};
    if (intakeClosed.get(context) && countBusy(state) === 0 && waiting.size(context) === 0) {
      return forceComplete("shut down");
    }
    return deadEnd();
  }
}

/**
 * One long-lived Flow per vendor account (Flow ID: vendor-account-<account>).
 * It owns the waiting list (at most 500) and 25 translation slots.
 */
export class AccountFlow implements Flow<string> {
  private readonly open = new OpenAccount();
  private readonly take = new Take();
  private readonly run: Run;
  private readonly await_: Await;
  private readonly release = new Release();
  private readonly finalize = new Finalize();

  public constructor(client: () => Client, translation: () => TranslationFlow) {
    this.run = new Run(client, translation);
    this.await_ = new Await(client);
  }

  public getFlowType(): string { return "VendorAccountFlow"; }

  public getSteps(): StepList<string> {
    return StepList.startStep(this.open).otherSteps(this.take, this.run, this.await_, this.release, this.finalize);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [intakeClosed, slots, admission], channels: [waiting] };
  }

  /** Offers one document. Answers "accepted", "full", or "closed" (use reopenAndAdmit then). */
  public admit(context: Context, request: TranslationRequest): RPCResult<string> {
    if (intakeClosed.get(context)) return { output: "closed" };
    if (waiting.size(context) >= MAX_WAITING) return { output: "full" };
    waiting.publish(context, request);
    return { output: "accepted" };
  }

  /** Offers one document to a closed account: the account opens again, even when the document is refused. */
  public reopenAndAdmit(context: Context, request: TranslationRequest): RPCResult<string> {
    const nextSteps: StepMovement<SlotInput>[] = [];
    if (intakeClosed.get(context)) {
      intakeClosed.set(context, false);
      const state = { ...(slots.get(context) ?? {}) };
      for (let slot = 0; slot < MAX_RUNNING; slot++) {
        if (state[String(slot)] === undefined) {
          state[String(slot)] = "idle";
          nextSteps.push(StepMovement.of(Take, { slot }));
        }
      }
      slots.set(context, state);
    }
    if (waiting.size(context) >= MAX_WAITING) return { output: "full", nextSteps };
    waiting.publish(context, request);
    return { output: "accepted", nextSteps };
  }

  /** Closes the intake: nothing new starts, running translations finish, then the account shuts down. */
  public closeIntake(context: Context): RPCResult<string> {
    if (intakeClosed.get(context)) return { output: "already closed" };
    intakeClosed.set(context, true);
    const state: Slots = {};
    for (const [slot, value] of Object.entries(slots.get(context) ?? {})) {
      if (value === "busy") state[slot] = value; // idle slots lose their Take Step below
    }
    slots.set(context, state);
    return { output: "closed", cancelingSteps: [Take], nextSteps: [StepMovement.of(Finalize, "close")] };
  }

  public getAccountState(context: Context): RPCResult<AccountState> {
    return {
      output: {
        closed: intakeClosed.get(context) ?? false,
        waiting: waiting.size(context),
        running: countBusy(slots.get(context) ?? {}),
      },
    };
  }
}

const admitOptions = { inputCodec: requestCodec, outputCodec: stringCodec, timeoutMs: 30_000, lockWaitMs: 15_000 };
declareRPCMethod(AccountFlow, "admit", { ...admitOptions, lockAttributes: [admissionLock] });
declareRPCMethod(AccountFlow, "reopenAndAdmit", { ...admitOptions, lockAttributes: [admissionLock, stateLock] });
declareRPCMethod(AccountFlow, "closeIntake", {
  outputCodec: stringCodec, timeoutMs: 30_000, lockWaitMs: 15_000, lockAttributes: [admissionLock, stateLock],
});
declareRPCMethod(AccountFlow, "getAccountState", { outputCodec: jsonCodec<AccountState>() });

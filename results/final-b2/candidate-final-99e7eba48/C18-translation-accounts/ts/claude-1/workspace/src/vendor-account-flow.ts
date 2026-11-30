import {
  Attribute,
  Channel,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  StepList,
  StepMovement,
  Timer,
  Wait,
  booleanCodec,
  declareRPCMethod,
  forceCompleteIfChannelsEmpty,
  goTo,
  IdReusePolicy,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { ACCOUNT_RECONCILE_MS, MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT, accountFlowId } from "./config.js";
import {
  accountEventCodec,
  accountInputCodec,
  refListCodec,
  translationRefCodec,
  type AccountEvent,
  type TranslationRef,
} from "./contracts.js";
import type { DexRuntime } from "./runtime.js";

/** Start input of an account Flow. */
export interface AccountInput {
  readonly accountNumber: number;
}

/** Documents waiting for a free vendor slot, oldest first. At most MAX_WAITING_PER_ACCOUNT. */
export const waitingDocuments = new Attribute("waiting-documents", refListCodec);
/** Documents being translated right now. At most MAX_RUNNING_PER_ACCOUNT. */
export const runningDocuments = new Attribute("running-documents", refListCodec);
/** True once operations closed the intake; the account shuts down when the last running document ends. */
export const intakeClosed = new Attribute("intake-closed", booleanCodec);
/** Every change of the account arrives here and is applied by one Step, in order. */
const accountEvents = new Channel("account-events", accountEventCodec);

const GONE_ERRORS = [FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError];
function isGone(error: unknown): boolean {
  return GONE_ERRORS.some((type) => error instanceof type);
}

async function inChunks<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(work));
  }
}

// dex:group group-id:account group-label:"Vendor account"
// dex:explanation text:"Apply offers, finished documents and intake closing, then start waiting documents while slots are free."
class ProcessAccountEvents implements Step<AccountInput> {
  public readonly inputCodec = accountInputCodec;

  public constructor(private readonly runtime: DexRuntime) {}

  public getStepType(): string {
    return "ProcessAccountEvents";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 5 * 60_000, executeRetry: { maximumAttempts: 20, totalDurationMs: 60 * 60_000 } };
  }

  public waitFor(_context: Context, _input: AccountInput): Wait {
    return Wait.anyOf(accountEvents.atLeast(1), Timer.byDuration(ACCOUNT_RECONCILE_MS, "reconcile-account"));
  }

  public async execute(context: AsyncContext, input: AccountInput): Promise<StepDecision> {
    const events: readonly AccountEvent[] = accountEvents.results(context);
    let waiting: TranslationRef[] = [...(waitingDocuments.get(context) ?? [])];
    let running: TranslationRef[] = [...(runningDocuments.get(context) ?? [])];
    let closed = intakeClosed.get(context) ?? false;
    const same = (a: TranslationRef, id: string) => a.translationId === id;

    // Tell a translation its offer is not kept; it offers again after a delay.
    const sendDecision = async (ref: TranslationRef, decision: "start" | "reoffer"): Promise<boolean> => {
      try {
        await this.runtime.client.invokeRPC(this.runtime.translationFlow.receiveAdmissionDecision, ref.translationId, {
          round: ref.round,
          decision,
        });
        return true;
      } catch (error: unknown) {
        if (isGone(error)) return false; // stopped or finished translation: drop it
        throw error;
      }
    };
    const startWaitingWhileSlotsAreFree = async (): Promise<void> => {
      while (!closed && running.length < MAX_RUNNING_PER_ACCOUNT && waiting.length > 0) {
        const head = waiting[0]!;
        const delivered = await sendDecision(head, "start");
        waiting = waiting.slice(1);
        if (delivered) running = [...running, head];
      }
    };

    // 1. Documents that finished give their slot back.
    for (const event of events) {
      if (event.kind === "finished") {
        running = running.filter((ref) => !(same(ref, event.translationId) && ref.round === event.round));
      }
    }
    // 2. A timer wake-up checks that running documents are still open; operators can stop a translation, which reports nothing.
    if (context.hasTimerFired()) {
      const stillOpen = new Set<string>();
      await inChunks(running, 25, async (ref) => {
        try {
          if ((await this.runtime.client.describeFlow(ref.translationId)).status === "running") stillOpen.add(ref.translationId);
        } catch (error: unknown) {
          if (!isGone(error)) throw error;
        }
      });
      running = running.filter((ref) => stillOpen.has(ref.translationId));
    }
    // 3. Intake closing: no new start, every waiting document goes back to its translation.
    if (events.some((event) => event.kind === "close") && !closed) {
      closed = true;
      const returned = waiting;
      waiting = [];
      await inChunks(returned, 25, async (ref) => {
        await sendDecision(ref, "reoffer");
      });
    }
    await startWaitingWhileSlotsAreFree();
    // 4. Offers, in arrival order.
    for (const event of events) {
      if (event.kind !== "offer") continue;
      const offered: TranslationRef = { translationId: event.translationId, round: event.round };
      const inRunning = running.find((ref) => same(ref, offered.translationId));
      if (inRunning) {
        if (inRunning.round >= offered.round) continue; // repeated offer
        running = running.filter((ref) => !same(ref, offered.translationId)); // an older round was abandoned
      }
      const inWaiting = waiting.find((ref) => same(ref, offered.translationId));
      if (inWaiting) {
        if (inWaiting.round < offered.round) {
          waiting = waiting.map((ref) => (same(ref, offered.translationId) ? offered : ref));
        }
        continue;
      }
      if (closed || waiting.length >= MAX_WAITING_PER_ACCOUNT) {
        await sendDecision(offered, "reoffer"); // refused: the translation offers again later
        continue;
      }
      waiting = [...waiting, offered];
      await startWaitingWhileSlotsAreFree();
    }

    waitingDocuments.set(context, waiting);
    runningDocuments.set(context, running);
    intakeClosed.set(context, closed);

    const idle = context.hasTimerFired() && events.length === 0 && waiting.length === 0 && running.length === 0;
    if ((closed && running.length === 0) || idle) {
      // Completes only when no event is pending; otherwise the events are handled first.
      return forceCompleteIfChannelsEmpty(closed ? "closed" : "idle", StepMovement.of(ProcessAccountEvents, input), accountEvents);
    }
    return goTo(ProcessAccountEvents, input);
  }
}

export class VendorAccountFlow implements Flow<AccountInput> {
  private readonly processAccountEvents: ProcessAccountEvents;

  public constructor(runtime: DexRuntime) {
    this.processAccountEvents = new ProcessAccountEvents(runtime);
  }

  public getFlowType(): string {
    return "VendorAccountFlow";
  }

  public getSteps(): StepList<AccountInput> {
    return StepList.startStep(this.processAccountEvents);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [waitingDocuments, runningDocuments, intakeClosed], channels: [accountEvents] };
  }

  /** A translation asks for a place on this account. The answer arrives later as an admission decision. */
  public offerTranslation(context: Context, ref: TranslationRef): void {
    accountEvents.publish(context, { kind: "offer", translationId: ref.translationId, round: ref.round });
  }

  /** A translation ended and gives its slot back. */
  public reportTranslationFinished(context: Context, ref: TranslationRef): void {
    accountEvents.publish(context, { kind: "finished", translationId: ref.translationId, round: ref.round });
  }

  /** Operations: no new translation starts, running ones finish, then the account shuts down. */
  public closeAccountIntake(context: Context): void {
    accountEvents.publish(context, { kind: "close" });
  }
}

declareRPCMethod(VendorAccountFlow, "offerTranslation", { inputCodec: translationRefCodec });
declareRPCMethod(VendorAccountFlow, "reportTranslationFinished", { inputCodec: translationRefCodec });
declareRPCMethod(VendorAccountFlow, "closeAccountIntake", {});

/** Starts the account's Flow when it is not running (first use or after a shutdown). */
export async function ensureAccountOpen(runtime: DexRuntime, accountNumber: number): Promise<void> {
  try {
    await runtime.client.startFlow(runtime.accountFlow, accountFlowId(accountNumber), { accountNumber }, {
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
    });
  } catch (error: unknown) {
    if (!(error instanceof FlowAlreadyStartedError)) throw error; // already open
  }
}

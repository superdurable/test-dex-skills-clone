import {
  Channel, Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, StepList,
  StepMovement, Timer, Wait, declareRPCMethod, deadEnd, forceComplete, goTo, goToMany, stringCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT, accountInputCodec, admitResultCodec, closeResultCodec,
  documentCodec, json, ledgerAttr, trAttemptAttr, trStatusAttr, type AccountInput, type AdmitResult, type CloseResult,
  type Document, type Ledger,
} from "./model.js";
import type { TranslationFlow } from "./translation-flow.js";

const queue = new Channel("intake-queue", documentCodec);
const shutdown = new Channel("shutdown-tokens", stringCodec);

const FOREVER = { totalDurationMs: 30 * 24 * 3_600_000 }; // never give up on bookkeeping

function emptyLedger(): Ledger {
  return { closed: false, live: MAX_RUNNING_PER_ACCOUNT, waiting: 0, running: 0, known: {} };
}
export function initialLedger(): InitialAttribute<Ledger> {
  return InitialAttribute.of(ledgerAttr, emptyLedger());
}

export interface AccountServices {
  readonly getClient: () => Client;
  readonly getTranslationFlow: () => TranslationFlow;
  readonly pollMs: number;
}

function withKnownRemoved(ledger: Ledger, submission: string, wasRunning: boolean): Ledger {
  if (!(submission in ledger.known)) return ledger;
  const known = { ...ledger.known };
  delete known[submission];
  return {
    ...ledger,
    known,
    waiting: wasRunning ? ledger.waiting : Math.max(0, ledger.waiting - 1),
    running: wasRunning ? Math.max(0, ledger.running - 1) : ledger.running,
  };
}

// dex:group group-id:boot group-label:"Open account"
// dex:explanation text:"Starts the fixed number of worker Steps that cap concurrent translations."
class OpenAccount implements Step<AccountInput> {
  public readonly inputCodec = accountInputCodec;
  public constructor(private readonly take: () => Step<string>) {}
  public getStepType(): string {
    return "OpenAccount";
  }
  public execute(_context: Context, _input: AccountInput): StepDecision {
    const movements = Array.from({ length: MAX_RUNNING_PER_ACCOUNT }, (_, i) =>
      StepMovement.of(this.take(), `slot-${i + 1}`),
    );
    return goToMany(...movements);
  }
}

// dex:group group-id:take group-label:"Take document"
// dex:explanation text:"A slot takes the next waiting document, or leaves when intake is closed."
class TakeDocument implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string {
    return "TakeDocument";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ledgerAttr.lock()], executeRetry: FOREVER };
  }
  public waitFor(_context: Context, _slot: string): Wait {
    // shutdown is declared first so it wins over a queued document
    return Wait.anyOf(shutdown.forOne(), queue.forOne());
  }
  public execute(context: Context, slot: string): StepDecision {
    const ledger = ledgerAttr.get(context) ?? emptyLedger();
    if (shutdown.results(context).length > 0) {
      const live = ledger.live - 1;
      if (live <= 0) {
        // Last slot out: documents still waiting go back to their submissions, which re-offer them later.
        ledgerAttr.set(context, { closed: true, live: 0, waiting: 0, running: 0, known: {} });
        return forceComplete({ closed: true });
      }
      ledgerAttr.set(context, { ...ledger, live });
      return deadEnd();
    }
    const [doc] = queue.results(context);
    if (!doc) return goTo(TakeDocument, slot);
    if (ledger.closed) {
      // Intake was closed after admission: no new translation starts; the submission re-offers it.
      ledgerAttr.set(context, withKnownRemoved(ledger, doc.submissionNumber, false));
      return goTo(TakeDocument, slot);
    }
    ledgerAttr.set(context, {
      ...ledger,
      waiting: Math.max(0, ledger.waiting - 1),
      running: ledger.running + 1,
      known: { ...ledger.known, [doc.submissionNumber]: "running" },
    });
    return goTo(StartTranslation, { slot, doc });
  }
}

interface SlotWork {
  readonly slot: string;
  readonly doc: Document;
}
const slotWorkCodec = json<SlotWork>("SlotWork");

// dex:group group-id:run group-label:"Translate document"
// dex:explanation text:"Starts the document's own translation job under its translation number."
class StartTranslation implements Step<SlotWork> {
  public readonly inputCodec = slotWorkCodec;
  public constructor(private readonly services: AccountServices) {}
  public getStepType(): string {
    return "StartTranslation";
  }
  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER };
  }
  public async execute(_context: Context, work: SlotWork): Promise<StepDecision> {
    const { doc } = work;
    const client = this.services.getClient();
    // A document whose submission was stopped while it waited must not start.
    const submission = await client.describeFlow(doc.submissionNumber).catch((e: unknown) => {
      if (e instanceof FlowNotFoundError) return undefined;
      throw e;
    });
    if (submission && submission.status !== "running") return goTo(ReleaseSlot, work);
    try {
      await client.startFlow(this.services.getTranslationFlow(), doc.translationNumber, doc, {
        requestId: `translate:${doc.translationNumber}:${doc.attempt}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
        attributes: [InitialAttribute.of(trAttemptAttr, doc.attempt), InitialAttribute.of(trStatusAttr, "running")],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error; // already translating or translated
    }
    return goTo(AwaitTranslation, work);
  }
}

// dex:group group-id:run group-label:"Translate document"
// dex:explanation text:"Keeps the slot busy until the translation job has ended, however it ended."
class AwaitTranslation implements Step<SlotWork> {
  public readonly inputCodec = slotWorkCodec;
  public constructor(private readonly services: AccountServices) {}
  public getStepType(): string {
    return "AwaitTranslation";
  }
  public getStepOptions(): StepOptions {
    return { executeRetry: FOREVER };
  }
  public waitFor(_context: Context, _work: SlotWork): Wait {
    return Wait.until(Timer.byDuration(this.services.pollMs, "poll-translation"));
  }
  public async execute(_context: Context, work: SlotWork): Promise<StepDecision> {
    try {
      const info = await this.services.getClient().describeFlow(work.doc.translationNumber);
      if (info.status === "running") return goTo(AwaitTranslation, work);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    return goTo(ReleaseSlot, work); // completed, failed, stopped by an operator, or gone
  }
}

// dex:group group-id:run group-label:"Translate document"
// dex:explanation text:"Frees the slot and the document's place in the account's books."
class ReleaseSlot implements Step<SlotWork> {
  public readonly inputCodec = slotWorkCodec;
  public getStepType(): string {
    return "ReleaseSlot";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ledgerAttr.lock()], executeRetry: FOREVER };
  }
  public execute(context: Context, work: SlotWork): StepDecision {
    const ledger = ledgerAttr.get(context) ?? emptyLedger();
    ledgerAttr.set(context, withKnownRemoved(ledger, work.doc.submissionNumber, true));
    return goTo(TakeDocument, work.slot);
  }
}

/**
 * One vendor account: at most 25 translations at once (25 slots), at most 500 documents waiting.
 * Flow ID = account flow id; one run per "open" period. Closing drains running work and ends the run.
 */
export class AccountFlow implements Flow<AccountInput> {
  private readonly open: OpenAccount;
  private readonly take = new TakeDocument();
  private readonly start: StartTranslation;
  private readonly await: AwaitTranslation;
  private readonly release = new ReleaseSlot();

  public constructor(services: AccountServices) {
    this.open = new OpenAccount(() => this.take);
    this.start = new StartTranslation(services);
    this.await = new AwaitTranslation(services);
  }

  public getFlowType(): string {
    return "VendorAccountFlow";
  }

  public getSteps(): StepList<AccountInput> {
    return StepList.startStep(this.open).otherSteps(this.take, this.start, this.await, this.release);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [ledgerAttr], channels: [queue, shutdown] };
  }

  /** Offer one document. Refuses (never grows) when the waiting list is full or intake is closed. */
  public admit(context: Context, doc: Document): RPCResult<AdmitResult> {
    const ledger = ledgerAttr.get(context) ?? emptyLedger();
    if (doc.submissionNumber in ledger.known) return { output: { outcome: "accepted" } }; // repeat offer
    if (ledger.closed) return { output: { outcome: "closed" } };
    if (ledger.waiting >= MAX_WAITING_PER_ACCOUNT) return { output: { outcome: "full" } };
    queue.publish(context, doc);
    ledgerAttr.set(context, {
      ...ledger,
      waiting: ledger.waiting + 1,
      known: { ...ledger.known, [doc.submissionNumber]: "waiting" },
    });
    return { output: { outcome: "accepted" } };
  }

  /** Close current intake: nothing new starts, running translations finish, then the run ends. */
  public closeIntake(context: Context): RPCResult<CloseResult> {
    const ledger = ledgerAttr.get(context) ?? emptyLedger();
    if (ledger.closed) return { output: { closing: true } };
    ledgerAttr.set(context, { ...ledger, closed: true });
    for (let i = 0; i < ledger.live; i++) shutdown.publish(context, `shutdown-${i}`);
    return { output: { closing: true } };
  }
}

declareRPCMethod(AccountFlow, "admit", {
  inputCodec: documentCodec,
  outputCodec: admitResultCodec,
  lockAttributes: [ledgerAttr.lock()],
});
declareRPCMethod(AccountFlow, "closeIntake", {
  outputCodec: closeResultCodec,
  lockAttributes: [ledgerAttr.lock()],
});

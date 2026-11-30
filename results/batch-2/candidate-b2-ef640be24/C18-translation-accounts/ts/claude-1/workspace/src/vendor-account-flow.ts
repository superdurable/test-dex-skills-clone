import {
  Attribute, Channel, FlowNotActiveOrNotFoundError, FlowNotFoundError, StepList, StepMovement, Timer, Wait,
  declareRPCMethod, forceCompleteIfChannelsEmpty, goTo, goToMany, jsonCodec, stringCodec, voidCodec,
  booleanCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT, RECONCILE_INTERVAL_MS } from "./accounts.js";
import type { Directory } from "./directory.js";

export interface AccountLoad {
  readonly intake: "open" | "closing" | "closed";
  readonly waiting: number;
  readonly translating: number;
}

export type OfferAnswer = "accepted" | "full" | "closed";

// "open" accepts offers; "closing" refuses them while running documents finish.
export const accountIntake = new Attribute("account-intake", stringCodec);
// Documents being translated right now. Only the serving Step writes it.
export const runningDocuments = new Attribute("running-documents", jsonCodec<string[]>());
// Translation numbers that wait for a free slot, FIFO.
export const waitingDocuments = new Channel("waiting-documents", stringCodec);
// Translation numbers whose translation ended (reported by the job, or found by the reconcile loop).
export const finishedDocuments = new Channel("finished-documents", stringCodec);
export const closeRequests = new Channel("close-requests", stringCodec);

const intakeLock = accountIntake.lock();

// dex:group group-id:lifecycle group-label:"Account lifecycle"
// dex:explanation text:"Opens the account intake and starts the serving and reconcile loops."
class OpenAccount implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "OpenAccount"; }
  public execute(context: Context, _accountFlowId: string): StepDecision {
    runningDocuments.set(context, []);
    return goToMany(StepMovement.of(ServeIntake, undefined), StepMovement.of(ReconcileRunning, undefined));
  }
}

// dex:group group-id:serving group-label:"Serving"
// dex:explanation text:"Hands waiting documents to free slots and records finished ones."
class ServeIntake implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly directory: Directory) {}
  public getStepType(): string { return "ServeIntake"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 30_000 } };
  }
  public waitFor(context: Context, _input: void): Wait {
    if (accountIntake.get(context) !== "open") return Wait.skipImmediately();
    if ((runningDocuments.get(context) ?? []).length >= MAX_RUNNING_PER_ACCOUNT) {
      return Wait.anyOf(finishedDocuments.atLeast(1, "finished"), closeRequests.forOne("close"));
    }
    return Wait.anyOf(
      finishedDocuments.atLeast(1, "finished"), closeRequests.forOne("close"), waitingDocuments.forOne("document"),
    );
  }
  public async execute(context: Context, _input: void): Promise<StepDecision> {
    const finished = new Set(finishedDocuments.results(context));
    const running = (runningDocuments.get(context) ?? []).filter((id) => !finished.has(id));
    const consumed = waitingDocuments.results(context);
    if (accountIntake.get(context) !== "open") {
      // Closing started while this wait was being satisfied: nothing new starts.
      for (const id of consumed) await releaseWaitingDocument(this.directory, id);
      runningDocuments.set(context, running);
      return goTo(DrainAccountForClose, undefined);
    }
    for (const id of consumed) {
      if (running.includes(id)) continue; // a repeated offer of a document that already runs
      if (await grantSlot(this.directory, id)) running.push(id);
    }
    runningDocuments.set(context, running);
    return goTo(ServeIntake, undefined);
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Starts nothing new, returns waiting documents to their jobs, and shuts the account down when the running ones are done."
class DrainAccountForClose implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly directory: Directory) {}
  public getStepType(): string { return "DrainAccountForClose"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 30_000 } };
  }
  public waitFor(context: Context, _input: void): Wait {
    const idle = (runningDocuments.get(context) ?? []).length === 0
      && waitingDocuments.size(context) === 0 && finishedDocuments.size(context) === 0;
    if (idle) return Wait.skipImmediately();
    return Wait.anyOf(finishedDocuments.atLeast(1, "finished"), waitingDocuments.forOne("document"));
  }
  public async execute(context: Context, _input: void): Promise<StepDecision> {
    const finished = new Set(finishedDocuments.results(context));
    const running = (runningDocuments.get(context) ?? []).filter((id) => !finished.has(id));
    for (const id of waitingDocuments.results(context)) await releaseWaitingDocument(this.directory, id);
    runningDocuments.set(context, running);
    if (running.length > 0) return goTo(DrainAccountForClose, undefined);
    // Completes only when no offer or report is still queued; otherwise drain once more.
    return forceCompleteIfChannelsEmpty(
      "closed",
      StepMovement.of(DrainAccountForClose, undefined),
      waitingDocuments,
      finishedDocuments,
    );
  }
}

// dex:group group-id:reconcile group-label:"Reconcile"
// dex:explanation text:"Periodically reports running documents whose translation job no longer runs, for example one an operator stopped."
class ReconcileRunning implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly directory: Directory) {}
  public getStepType(): string { return "ReconcileRunning"; }
  public getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 60_000 }; }
  public waitFor(_context: Context, _input: void): Wait {
    return Wait.until(Timer.byDuration(RECONCILE_INTERVAL_MS, "reconcile"));
  }
  public async execute(context: Context, _input: void): Promise<StepDecision> {
    for (const id of runningDocuments.get(context) ?? []) {
      if (!(await isJobRunning(this.directory, id))) finishedDocuments.publish(context, id);
    }
    return goTo(ReconcileRunning, undefined);
  }
}

async function grantSlot(directory: Directory, translationId: string): Promise<boolean> {
  try {
    return await directory.client.invokeRPC(directory.jobFlow.grantTranslationSlot, translationId);
  } catch (error: unknown) {
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return false; // job is gone
    throw error;
  }
}

async function releaseWaitingDocument(directory: Directory, translationId: string): Promise<void> {
  try {
    await directory.client.invokeRPC(directory.jobFlow.releaseTranslationOffer, translationId);
  } catch (error: unknown) {
    if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
  }
}

async function isJobRunning(directory: Directory, translationId: string): Promise<boolean> {
  try {
    return (await directory.client.describeFlow(translationId)).status === "running";
  } catch (error: unknown) {
    if (error instanceof FlowNotFoundError) return false;
    throw error;
  }
}

/** One vendor account: at most 25 running, at most 500 waiting, and an intake that operations can close. */
export class VendorAccountFlow implements Flow<string> {
  private readonly openAccount = new OpenAccount();
  private readonly serveIntake: ServeIntake;
  private readonly drainAccountForClose: DrainAccountForClose;
  private readonly reconcileRunning: ReconcileRunning;

  public constructor(directory: Directory) {
    this.serveIntake = new ServeIntake(directory);
    this.drainAccountForClose = new DrainAccountForClose(directory);
    this.reconcileRunning = new ReconcileRunning(directory);
  }

  public getFlowType(): string { return "VendorAccountFlow"; }

  public getSteps(): StepList<string> {
    return StepList.startStep(this.openAccount).otherSteps(
      this.serveIntake, this.drainAccountForClose, this.reconcileRunning,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [accountIntake, runningDocuments],
      channels: [waitingDocuments, finishedDocuments, closeRequests],
    };
  }

  /** A job offers its document. Refused ("full" or "closed") offers are repeated by the job later. */
  public offerTranslation(context: Context, translationId: string): RPCResult<OfferAnswer> {
    if (accountIntake.get(context) !== "open") return { output: "closed" };
    if (waitingDocuments.size(context) >= MAX_WAITING_PER_ACCOUNT) return { output: "full" };
    waitingDocuments.publish(context, translationId);
    return { output: "accepted" };
  }

  public reportTranslationFinished(context: Context, translationId: string): RPCResult<boolean> {
    finishedDocuments.publish(context, translationId);
    return { output: true };
  }

  /** Operations: no new translation starts; running ones finish; then the account shuts down. */
  public closeAccountIntake(context: Context): RPCResult<boolean> {
    if (accountIntake.get(context) !== "open") return { output: false };
    accountIntake.set(context, "closing");
    closeRequests.publish(context, "close");
    return { output: true };
  }

  public getAccountLoad(context: Context): RPCResult<AccountLoad> {
    const intake = accountIntake.get(context) === "open" ? "open" : "closing";
    return {
      output: {
        intake,
        waiting: waitingDocuments.size(context),
        translating: (runningDocuments.get(context) ?? []).length,
      },
    };
  }
}

const lockOffers = { lockAttributes: [intakeLock] };
declareRPCMethod(VendorAccountFlow, "offerTranslation", { inputCodec: stringCodec, outputCodec: stringCodec, ...lockOffers });
declareRPCMethod(VendorAccountFlow, "reportTranslationFinished", { inputCodec: stringCodec, outputCodec: booleanCodec });
declareRPCMethod(VendorAccountFlow, "closeAccountIntake", { outputCodec: booleanCodec, ...lockOffers });
declareRPCMethod(VendorAccountFlow, "getAccountLoad", { outputCodec: jsonCodec<AccountLoad>() });


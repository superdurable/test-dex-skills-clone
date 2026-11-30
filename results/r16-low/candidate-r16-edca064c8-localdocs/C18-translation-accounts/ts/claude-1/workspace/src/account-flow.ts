import {
  Attribute, AttributeMap, Channel, GracefulCompletion, StepList, StepMovement, StepRef, Timer, Wait,
  booleanCodec, deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, stringCodec, voidCodec,
  IdReusePolicy, declareRPCMethod,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT, TRACK_POLL_MS, requestCodec, translationNumberOf,
  type AccountStats, type Services, type TranslationRequest,
} from "./domain.js";

// State of one open period ("run") of a vendor account.
const accountName = new Attribute("account-name", stringCodec);
const intakeClosed = new Attribute("intake-closed", booleanCodec);
/** slot number -> submission number being translated in that slot. Each slot writes only its own key. */
const slots = new AttributeMap("slots", stringCodec);
/** The waiting list: documents admitted and not yet started. */
const requests = new Channel("requests", requestCodec);
const closeRequests = new Channel("close-requests", stringCodec);

interface SlotInput { readonly slot: number }
interface HandleInput extends SlotInput { readonly request: TranslationRequest }
interface TrackInput extends HandleInput { readonly runId: string }
const slotCodec = jsonCodec<SlotInput>();
const handleCodec = jsonCodec<HandleInput>();
const trackCodec = jsonCodec<TrackInput>();

/** Start step: opens the account and launches the 25 translation slots and the intake closer. */
class OpenIntake implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "OpenIntake"; }
  public execute(context: Context, account: string): StepDecision {
    accountName.set(context, account);
    intakeClosed.set(context, false);
    const moves = Array.from({ length: MAX_RUNNING_PER_ACCOUNT }, (_, slot) =>
      StepMovement.of(new StepRef("HandleRequest"), { slot } as SlotInput));
    return goToMany(...moves, StepMovement.of(new StepRef("CloseIntake"), undefined));
  }
}

/** One of the 25 slots: takes one waiting document, or ends once the account is closing and the list is empty. */
class HandleRequest implements Step<SlotInput> {
  public readonly inputCodec = slotCodec;
  public getStepType(): string { return "HandleRequest"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [intakeClosed.lock()] }; }
  public waitFor(): Wait { return Wait.anyOf(requests.forOne(), GracefulCompletion.requested()); }
  public execute(context: Context, input: SlotInput): StepDecision {
    const [request] = requests.results(context);
    if (request === undefined) return deadEnd(); // graceful completion, nothing left to take
    if (intakeClosed.get(context)) return goTo(new StepRef("ReturnRequest"), { slot: input.slot, request } as HandleInput);
    slots.set(context, String(input.slot), request.submissionNumber);
    return goTo(new StepRef("StartTranslation"), { slot: input.slot, request } as HandleInput);
  }
}

/** The account closed before this document started: hand it back to be offered again, later. */
class ReturnRequest implements Step<HandleInput> {
  public readonly inputCodec = handleCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "ReturnRequest"; }
  public async execute(_context: Context, input: HandleInput): Promise<StepDecision> {
    const next: TranslationRequest = { ...input.request, returns: input.request.returns + 1 };
    const id = `${next.submissionNumber}.r${next.returns}`;
    await this.services.client().startFlow(this.services.submissionFlow(), id, next, {
      requestId: id, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return goTo(new StepRef("HandleRequest"), { slot: input.slot } as SlotInput);
  }
}

/** Starts the translation as its own top-level job (Flow ID = translation number). No lock held. */
class StartTranslation implements Step<HandleInput> {
  public readonly inputCodec = handleCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "StartTranslation"; }
  public async execute(_context: Context, input: HandleInput): Promise<StepDecision> {
    let runId: string;
    const number = translationNumberOf(input.request.submissionNumber);
    try {
      runId = await this.services.client().startFlow(this.services.translationFlow(), number, input.request, {
      requestId: `translation-start-${number}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (e) { console.error("StartTranslation failed", e); throw e; }
    return goTo(new StepRef("TrackTranslation"), { ...input, runId } as TrackInput);
  }
}

/** Keeps the slot busy until the translation run is closed (completed, failed or stopped by an operator). */
class TrackTranslation implements Step<TrackInput> {
  public readonly inputCodec = trackCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "TrackTranslation"; }
  public waitFor(): Wait { return Wait.until(Timer.byDuration(TRACK_POLL_MS, "track-poll")); }
  public async execute(context: Context, input: TrackInput): Promise<StepDecision> {
    const number = translationNumberOf(input.request.submissionNumber);
    let running = false;
    try {
      const info = await this.services.client().describeFlow(number);
      running = info.runId === input.runId && info.status === "running";
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (running) return goTo(new StepRef("TrackTranslation"), input);
    slots.delete(context, String(input.slot));
    return goTo(new StepRef("HandleRequest"), { slot: input.slot } as SlotInput);
  }
}

class CloseIntake implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "CloseIntake"; }
  public waitFor(): Wait { return Wait.until(closeRequests.forOne()); }
  public execute(): StepDecision { return gracefulComplete("closed"); }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && /not.?found/i.test(`${error.name} ${error.message}`);
}

/**
 * One open period of one vendor account. Flow ID = `vendor-account-<account>`; a new run starts when a
 * document is sent to a closed account. Admits at most 500 waiting and runs at most 25 translations.
 */
export class AccountFlow implements Flow<string> {
  private readonly openIntake = new OpenIntake();
  private readonly handleRequest = new HandleRequest();
  private readonly returnRequest: ReturnRequest;
  private readonly startTranslation: StartTranslation;
  private readonly trackTranslation: TrackTranslation;
  private readonly closeIntakeStep = new CloseIntake();

  public constructor(services: Services) {
    this.returnRequest = new ReturnRequest(services);
    this.startTranslation = new StartTranslation(services);
    this.trackTranslation = new TrackTranslation(services);
  }

  public getFlowType(): string { return "VendorAccountFlow"; }
  public getSteps(): StepList<string> {
    return StepList.startStep(this.openIntake).otherSteps(
      this.handleRequest, this.returnRequest, this.startTranslation, this.trackTranslation, this.closeIntakeStep);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [accountName, intakeClosed, slots], channels: [requests, closeRequests] };
  }

  /** Admission: "accepted", "full" (500 waiting) or "closed". Locks intakeClosed, so it never races a close. */
  public admitDocument(context: Context, request: TranslationRequest): RPCResult<string> {
    if (intakeClosed.get(context)) return { output: "closed" };
    if (requests.size(context) >= MAX_WAITING_PER_ACCOUNT) return { output: "full" };
    requests.publish(context, request);
    return { output: "accepted" };
  }

  /** Closes intake: no new translation starts; running ones finish; then the account run ends. */
  public closeIntake(context: Context): RPCResult<boolean> {
    if (intakeClosed.get(context)) return { output: false };
    intakeClosed.set(context, true);
    closeRequests.publish(context, "close");
    return { output: true };
  }

  public getAccountStats(context: Context): RPCResult<AccountStats> {
    return {
      output: {
        account: accountName.get(context) ?? "",
        state: intakeClosed.get(context) ? "closing" : "open",
        waiting: requests.size(context),
        translating: slots.getMapSize(context),
      },
    };
  }
}
declareRPCMethod(AccountFlow, "admitDocument", {
  inputCodec: requestCodec, outputCodec: stringCodec, lockAttributes: [intakeClosed.lock()],
});
declareRPCMethod(AccountFlow, "closeIntake", { outputCodec: booleanCodec, lockAttributes: [intakeClosed.lock()] });
declareRPCMethod(AccountFlow, "getAccountStats", {
  outputCodec: jsonCodec<AccountStats>(), loadAttributeMaps: [slots],
});

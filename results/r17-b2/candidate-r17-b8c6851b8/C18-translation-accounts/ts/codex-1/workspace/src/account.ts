import {
  Attribute, ExecuteFailure, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy,
  InitialAttribute, StepList, StepMovement, Timer, Wait, booleanCodec,
  deadEnd, goTo, goToMany, jsonCodec, rpc, voidCodec,
  type Client, type Context, type Flow, type FlowInfo, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  RECONCILE_MS, RUNNING_LIMIT, VENDOR_WINDOW_MS, WAITING_LIMIT,
  type Account, type Ticket,
} from "./model.js";
import { submissionState } from "./submission.js";
import { DocumentTranslation, translationOutcome, translationTicket } from "./translation.js";

interface Intake {
  phase: "open" | "draining" | "closed";
  closeRequestedAt: number;
  dispatchScheduled: boolean;
  waiting: Ticket[];
  running: Ticket[];
}

export const intake = new Attribute("intake", jsonCodec<Intake>()).writesRequireLock();

export function initialIntake(): Intake {
  return { phase: "open", closeRequestedAt: 0, dispatchScheduled: false, waiting: [], running: [] };
}

export function accountSummary(account: Account, state: Intake) {
  return {
    account,
    status: state.phase,
    waiting: state.waiting.length,
    running: state.running.length,
  };
}

// dex:group group-id:dispatch group-label:"Dispatch translations"
// dex:explanation text:"Reserve up to 25 slots from the waiting list while intake is open."
class ReserveWaiting implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType(): string { return "ReserveWaiting"; }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [intake.lock()],
      executeFailure: ExecuteFailure.proceedTo(ReserveWaiting, { executeLockAttributes: [intake.lock()] }),
    };
  }

  execute(context: Context): StepDecision {
    const state = intake.get(context) ?? initialIntake();
    state.dispatchScheduled = false;
    if (state.phase !== "open" || state.running.length >= RUNNING_LIMIT) {
      intake.set(context, state);
      return deadEnd();
    }

    const occupied = new Set<string>();
    for (const ticket of state.running) occupied.add(ticket.translationNumber);
    const toStart: Ticket[] = [];
    const stillWaiting: Ticket[] = [];
    for (const ticket of state.waiting) {
      if (state.running.length + toStart.length >= RUNNING_LIMIT ||
          occupied.has(ticket.translationNumber)) {
        stillWaiting.push(ticket);
      } else {
        occupied.add(ticket.translationNumber);
        toStart.push(ticket);
      }
    }
    intake.set(context, {
      ...state, waiting: stillWaiting, running: [...state.running, ...toStart],
    });
    if (toStart.length === 0) return deadEnd();
    return goToMany(...toStart.map((ticket) => StepMovement.of(StartReservedTranslation, ticket)));
  }
}

// dex:group group-id:dispatch group-label:"Dispatch translations"
// dex:explanation text:"Start or recover the independently tracked translation for this reservation."
class StartReservedTranslation implements Step<Ticket> {
  constructor(
    private readonly clientProvider: () => Client,
    private readonly translation: DocumentTranslation,
  ) {}

  getStepType(): string { return "StartReservedTranslation"; }
  getStepOptions(): StepOptions {
    return {
      waitForFailure: "proceed",
      executeFailure: ExecuteFailure.proceedTo(StartReservedTranslation, { waitForFailure: "proceed" }),
    };
  }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(1_000, "dispatch"));
  }

  async execute(context: Context, ticket: Ticket): Promise<StepDecision> {
    const clientProvider = this.clientProvider;
    const client = clientProvider();
    // Allow the submitter to durably record admission before this reservation
    // can complete. An expired submission run has already left active state.
    try {
      const [submission] = await client.getFlowRunAttributes(
        ticket.intakeRequestId, ticket.ticketId, submissionState,
      );
      if (!submission?.admitted) return goTo(StartReservedTranslation, ticket);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }

    const latest = await this.latestJob(ticket.translationNumber);
    if (latest) {
      const [identity] = await client.getFlowRunAttributes(
        ticket.translationNumber, latest.runId, translationTicket,
      );
      if (identity?.ticketId === ticket.ticketId) {
        return goTo(ReconcileTranslation, { ticket, runId: latest.runId, startedAt: latest.startedAt.getTime() });
      }
      if (latest.runId !== ticket.previousRunId || latest.status === "running") {
        return goTo(ReleaseReservation, ticket);
      }
    }

    context.cancellationSignal.throwIfAborted();
    try {
      const runId = await client.startFlow(this.translation, ticket.translationNumber, ticket, {
        requestId: ticket.ticketId,
        ignoreAlreadyStarted: true,
        idReusePolicy: ticket.previousRunId ? IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED : IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(translationTicket, ticket)],
      });
      return goTo(ReconcileTranslation, { ticket, runId, startedAt: Date.now() });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Resolve the competing start against its durable ticket on the next pass.
      return goTo(StartReservedTranslation, ticket);
    }
  }

  private async latestJob(translationNumber: string): Promise<FlowInfo | undefined> {
    try {
      const clientProvider = this.clientProvider;
      return await clientProvider().describeFlow(translationNumber);
    } catch (error) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}

interface TrackedTranslation {
  ticket: Ticket;
  runId: string;
  startedAt: number;
}

// dex:group group-id:dispatch group-label:"Dispatch translations"
// dex:explanation text:"Reconcile the exact Dex run before returning its slot to the account."
class ReconcileTranslation implements Step<TrackedTranslation> {
  constructor(private readonly clientProvider: () => Client) {}

  getStepType(): string { return "ReconcileTranslation"; }
  getStepOptions(): StepOptions {
    return {
      waitForFailure: "proceed",
      executeFailure: ExecuteFailure.proceedTo(ReconcileTranslation, { waitForFailure: "proceed" }),
    };
  }

  waitFor(_context: Context, tracked: TrackedTranslation): Wait {
    const age = Date.now() - tracked.startedAt;
    const delay = age < 60_000 ? RECONCILE_MS : age < 10 * 60_000 ? 15_000 : 60_000;
    return Wait.until(Timer.byDuration(delay, "check-translation"));
  }

  async execute(_context: Context, tracked: TrackedTranslation): Promise<StepDecision> {
    const { ticket, runId } = tracked;
    const clientProvider = this.clientProvider;
    const client = clientProvider();
    try {
      const info = await client.describeFlow(ticket.translationNumber, runId);
      if (info.status === "running") return goTo(ReconcileTranslation, tracked);

      const [outcome] = await client.getFlowRunAttributes(
        ticket.translationNumber, runId, translationOutcome,
      );
      if (outcome) return goTo(ReleaseReservation, ticket);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    // A direct Dex termination or missing outcome does not confirm that
    // the vendor stopped. Keep the permit until the longest call could end.
    return goTo(HoldUnconfirmedReservation, ticket);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch translations"
// dex:explanation text:"Keep capacity reserved through the vendor response window after an unconfirmed close."
class HoldUnconfirmedReservation implements Step<Ticket> {
  getStepType(): string { return "HoldUnconfirmedReservation"; }
  getStepOptions(): StepOptions { return { waitForFailure: "proceed" }; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(VENDOR_WINDOW_MS, "uncertain-translation"));
  }

  execute(context: Context, ticket: Ticket): StepDecision {
    if (!context.hasTimerFired()) return goTo(HoldUnconfirmedReservation, ticket);
    return goTo(ReleaseReservation, ticket);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch translations"
// dex:explanation text:"Release one slot and finalize the close when the last running translation settles."
class ReleaseReservation implements Step<Ticket> {
  getStepType(): string { return "ReleaseReservation"; }
  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [intake.lock()],
      executeFailure: ExecuteFailure.proceedTo(ReleaseReservation, { executeLockAttributes: [intake.lock()] }),
    };
  }

  execute(context: Context, ticket: Ticket): StepDecision {
    const state = intake.get(context) ?? initialIntake();
    const running: Ticket[] = [];
    for (const entry of state.running) {
      if (entry.ticketId !== ticket.ticketId) running.push(entry);
    }
    const phase = state.phase === "draining" && running.length === 0 ? "closed" : state.phase;
    const wakeDispatch = phase === "open" && state.waiting.length > 0 && !state.dispatchScheduled;
    intake.set(context, { ...state, phase, running, dispatchScheduled: state.dispatchScheduled || wakeDispatch });
    if (wakeDispatch) return goTo(ReserveWaiting, undefined);
    return deadEnd();
  }
}

export class VendorAccount implements Flow<void> {
  private readonly reserveWaiting = new ReserveWaiting();
  private readonly startReservedTranslation: StartReservedTranslation;
  private readonly reconcileTranslation: ReconcileTranslation;
  private readonly holdUnconfirmedReservation = new HoldUnconfirmedReservation();
  private readonly releaseReservation = new ReleaseReservation();

  constructor(getClient: () => Client, translation: DocumentTranslation) {
    this.startReservedTranslation = new StartReservedTranslation(getClient, translation);
    this.reconcileTranslation = new ReconcileTranslation(getClient);
  }

  getFlowType(): string { return "VendorAccount"; }

  getSteps(): StepList<void> {
    return StepList.withoutStartStep(
      this.reserveWaiting, this.startReservedTranslation, this.reconcileTranslation,
      this.holdUnconfirmedReservation, this.releaseReservation,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [intake] };
  }

  @rpc({ lockAttributes: [intake.lock()], inputCodec: jsonCodec<Ticket>(), outputCodec: booleanCodec })
  admit(context: Context, ticket: Ticket): RPCResult<boolean> {
    const state = intake.get(context) ?? initialIntake();
    if (state.waiting.some((entry) => entry.ticketId === ticket.ticketId) ||
        state.running.some((entry) => entry.ticketId === ticket.ticketId)) {
      return { output: true };
    }
    if (state.phase === "draining" ||
        (state.phase === "closed" && ticket.submittedAt <= state.closeRequestedAt)) {
      return { output: false };
    }

    const accepted = state.waiting.length < WAITING_LIMIT;
    const wakeDispatch = !state.dispatchScheduled && state.running.length < RUNNING_LIMIT &&
      (accepted || state.waiting.length > 0);
    if (accepted || state.phase === "closed" || wakeDispatch) {
      intake.set(context, {
        ...state,
        phase: "open",
        waiting: accepted ? [...state.waiting, ticket] : state.waiting,
        dispatchScheduled: state.dispatchScheduled || wakeDispatch,
      });
    }
    if (wakeDispatch) {
      return { output: accepted, nextSteps: [StepMovement.of(ReserveWaiting, undefined)] };
    }
    return { output: accepted };
  }

  @rpc({ lockAttributes: [intake.lock()] })
  closeIntake(context: Context): RPCResult<ReturnType<typeof accountSummary>> {
    const state = intake.get(context) ?? initialIntake();
    if (state.phase === "open") {
      state.phase = state.running.length > 0 ? "draining" : "closed";
      state.closeRequestedAt = Date.now();
      intake.set(context, state);
    }
    const account = context.flowId.slice("vendor-".length) as Account;
    return { output: accountSummary(account, state) };
  }
}

import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { HOUR, LEDGER_TIMEOUT, METER_TIMEOUT, type ParkingServices } from "./services.js";

const CADENCE_MS = 6 * HOUR;

interface ExportWork {
  exportNumber: number;
  amountCents?: number;
}

interface BookingWork extends ExportWork {
  amountCents: number;
}

interface FailedExport extends ExportWork {
  failedAt: string;
  reason: string;
}

export interface AgreementState {
  totalExports: number;
  issued: number;
  booked: number;
  skipped: number;
  nextDueAtMs?: number;
  failures: Record<number, FailedExport>;
  completed: boolean;
}

export const agreementState =
  new Attribute("agreement-state", jsonCodec<AgreementState>()).writesRequireLock();

export function initialState(totalExports: number): AgreementState {
  return { totalExports, issued: 0, booked: 0, skipped: 0, failures: {}, completed: false };
}

function loadState(context: Context): AgreementState {
  const state = agreementState.get(context);
  if (state === undefined) {
    throw new Error("The agreement did not start with its state");
  }
  return state;
}

function nextDueAt(context: Context, state: AgreementState): number {
  return state.nextDueAtMs ?? context.flowStartedAt.getTime() + CADENCE_MS;
}

function allocateSlot(state: AgreementState, slotAtMs: number): number {
  const exportNumber = ++state.issued;
  state.nextDueAtMs = exportNumber < state.totalExports ? slotAtMs + CADENCE_MS : undefined;
  return exportNumber;
}

function isSettled(state: AgreementState): boolean {
  return state.booked + state.skipped === state.totalExports;
}

// dex:group group-id:schedule group-label:"Export schedule"
// dex:explanation text:"Claim the next numbered export at its durable deadline and schedule the following deadline independently."
class ScheduleExport implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "ScheduleExport"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  waitFor(context: Context): Wait {
    const dueAt = nextDueAt(context, loadState(context));
    // The Dex Timer wire format uses whole seconds.
    const delayMs = Math.max(0, Math.ceil((dueAt - Date.now()) / 1_000) * 1_000);
    return Wait.until(Timer.byDuration(delayMs, "export-due"));
  }

  execute(context: Context, _input: void): StepDecision {
    const state = loadState(context);
    const exportNumber = allocateSlot(state, nextDueAt(context, state));
    agreementState.set(context, state);

    if (state.issued < state.totalExports) {
      return goToMany(
        StepMovement.of(ReadTakings, { exportNumber }),
        StepMovement.of(ScheduleExport, undefined),
      );
    }
    return goTo(ReadTakings, { exportNumber });
  }
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Read the takings for the export's numbered meter period."
class ReadTakings implements Step<ExportWork> {
  constructor(private readonly services: ParkingServices) {}

  getStepType(): string { return "ReadTakings"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: METER_TIMEOUT + 5_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  async execute(context: Context, { exportNumber }: ExportWork): Promise<StepDecision> {
    const amountCents = await this.services.getTakings(context.flowId, exportNumber, context.cancellationSignal);
    return goTo(BookExport, { exportNumber, amountCents });
  }
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Book the saved takings using the agreement and export number as the stable ledger identity."
class BookExport implements Step<BookingWork> {
  constructor(private readonly services: ParkingServices) {}

  getStepType(): string { return "BookExport"; }

  getStepOptions(): StepOptions {
    const attemptTimeoutMs = LEDGER_TIMEOUT + 20_000;
    return {
      executeMethodTimeoutMs: attemptTimeoutMs,
      heartbeatTimeoutMs: attemptTimeoutMs,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 7 * HOUR },
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  async execute(context: Context, { exportNumber, amountCents }: BookingWork): Promise<StepDecision> {
    const bookingId = await this.services.book(context.flowId, exportNumber, amountCents, context.cancellationSignal);
    return goTo(RecordBooking, { exportNumber, bookingId });
  }
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Record the successful export and check whether the agreement can close."
class RecordBooking implements Step<{ exportNumber: number; bookingId: string }> {
  getStepType(): string { return "RecordBooking"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  execute(context: Context, booking: { exportNumber: number; bookingId: string }): StepDecision {
    const state = loadState(context);
    state.booked += 1;
    agreementState.set(context, state);
    context.recordEvent("ExportBooked", booking, jsonCodec());
    if (isSettled(state)) {
      return goTo(CloseAgreement, undefined);
    }
    return deadEnd();
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Expose the export number and final error after the attempt limit is reached."
class RecordExportFailure implements Step<ExportWork> {
  getStepType(): string { return "RecordExportFailure"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  execute(context: Context, work: ExportWork): StepDecision {
    const state = loadState(context);
    const stage = work.amountCents === undefined ? "Read takings" : "Book ledger";
    const failure = context.recoveryError;
    const reason = failure?.detail || failure?.errorType || "Attempt limit reached";
    state.failures[work.exportNumber] = {
      ...work,
      failedAt: new Date().toISOString(),
      reason: `${stage}: ${reason.slice(0, 1_200)}`,
    };
    agreementState.set(context, state);
    return deadEnd();
  }
}

// dex:group group-id:close group-label:"Agreement completion"
// dex:explanation text:"Complete the agreement after every export has been booked or skipped."
class CloseAgreement implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "CloseAgreement"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  execute(context: Context): StepDecision {
    const state = loadState(context);
    state.completed = true;
    agreementState.set(context, state);
    return gracefulComplete();
  }
}

export interface ActionReply {
  accepted: boolean;
  exportNumber?: number;
  reason?: string;
}

type NextAction = { action: "run" | "skip" };
const nextActionCodec = jsonCodec<NextAction>({
  decode(value) {
    if (typeof value === "object" && value !== null && "action" in value
      && (value.action === "run" || value.action === "skip")) {
      return { action: value.action };
    }
    throw new TypeError("Expected action run or skip");
  },
});

type FailedAction = { action: "retry" | "skip"; exportNumber: number };
const failedActionCodec = jsonCodec<FailedAction>({
  decode(value) {
    if (typeof value === "object" && value !== null && "action" in value
      && (value.action === "retry" || value.action === "skip") && "exportNumber" in value
      && typeof value.exportNumber === "number" && Number.isSafeInteger(value.exportNumber)
      && value.exportNumber > 0) {
      return { action: value.action, exportNumber: value.exportNumber };
    }
    throw new TypeError("Expected retry or skip and a positive export number");
  },
});

export class ParkingTreasuryAgreement implements Flow<void> {
  private readonly schedule = new ScheduleExport();
  private readonly readTakings: ReadTakings;
  private readonly bookExport: BookExport;
  private readonly recordBooking = new RecordBooking();
  private readonly recordFailure = new RecordExportFailure();
  private readonly close = new CloseAgreement();

  constructor(services: ParkingServices) {
    this.readTakings = new ReadTakings(services);
    this.bookExport = new BookExport(services);
  }

  getFlowType(): string { return "ParkingTreasuryAgreement"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.schedule).otherSteps(
      this.readTakings, this.bookExport, this.recordBooking, this.recordFailure, this.close,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [agreementState] };
  }

  @rpc({ inputCodec: nextActionCodec, lockAttributes: [agreementState.lock()] })
  changeNextExport(context: Context, input: NextAction): RPCResult<ActionReply> {
    const state = loadState(context);
    if (state.issued === state.totalExports) {
      return { output: { accepted: false, reason: "All scheduled exports have already been issued" } };
    }

    const exportNumber = allocateSlot(state, Date.now());
    const output = { accepted: true, exportNumber };
    const more = state.issued < state.totalExports;
    if (input.action === "run") {
      agreementState.set(context, state);
      if (more) {
        return {
          output,
          cancelingSteps: [ScheduleExport],
          nextSteps: [StepMovement.of(ReadTakings, { exportNumber }), StepMovement.of(ScheduleExport, undefined)],
        };
      }
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(ReadTakings, { exportNumber })] };
    }

    state.skipped += 1;
    agreementState.set(context, state);
    if (more) {
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(ScheduleExport, undefined)] };
    }
    if (isSettled(state)) {
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(CloseAgreement, undefined)] };
    }
    return { output, cancelingSteps: [ScheduleExport] };
  }

  @rpc({ inputCodec: failedActionCodec, lockAttributes: [agreementState.lock()] })
  resolveFailedExport(context: Context, { action, exportNumber }: FailedAction): RPCResult<ActionReply> {
    const state = loadState(context);
    const failure = state.failures[exportNumber];
    if (failure === undefined) {
      return { output: { accepted: false, exportNumber, reason: "Export is not awaiting a decision" } };
    }

    delete state.failures[exportNumber];
    const output = { accepted: true, exportNumber };
    if (action === "retry") {
      agreementState.set(context, state);
      const { amountCents } = failure;
      if (amountCents !== undefined) {
        return { output, nextSteps: [StepMovement.of(BookExport, { exportNumber, amountCents })] };
      }
      return { output, nextSteps: [StepMovement.of(ReadTakings, { exportNumber })] };
    }

    state.skipped += 1;
    agreementState.set(context, state);
    if (isSettled(state)) {
      return { output, nextSteps: [StepMovement.of(CloseAgreement, undefined)] };
    }
    return { output };
  }

  @rpc()
  readState(context: Context) {
    const state = loadState(context);
    const failures = Object.values(state.failures);
    const done = state.booked + state.skipped;
    return {
      output: {
        agreementId: context.flowId,
        runId: context.runId,
        startedAt: context.flowStartedAt.toISOString(),
        status: state.completed ? "completed" : "running",
        totalExports: state.totalExports,
        issued: state.issued,
        done,
        booked: state.booked,
        skipped: state.skipped,
        inProgress: state.issued - done - failures.length,
        nextExport: state.issued === state.totalExports ? null : {
          exportNumber: state.issued + 1,
          dueAt: new Date(nextDueAt(context, state)).toISOString(),
        },
        awaitingDecision: failures,
      },
    };
  }
}

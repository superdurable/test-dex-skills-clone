import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, forceComplete, goTo, goToMany, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { bookingReference, type ParkingServices } from "./services.js";

export const EXPORT_INTERVAL_MS = 6 * 60 * 60_000;
const LEDGER_METHOD_TIMEOUT_MS = 2 * 60 * 60_000 + 30_000;
const REJECTIONS_PER_ROUND = 3;

interface Slot {
  exportNumber: number;
  dueAtMs: number;
}

interface ExportJob extends Slot {
  round: number;
}

interface BookingJob extends ExportJob {
  amountCents: number;
  confirmedRejections: number;
}

type FailedExport =
  | { kind: "takings"; job: ExportJob; reason: string }
  | { kind: "ledger-rejected" | "ledger-uncertain"; job: BookingJob; reason: string };

type ExportOutcome =
  | { kind: "booked"; job: BookingJob; bookingId: string }
  | { kind: "failed"; failure: FailedExport };

interface AgreementState {
  exportCount: number;
  startedAtMs: number;
  next: Slot | null;
  booked: number;
  skipped: number;
  failures: Record<number, FailedExport>;
  completedAtMs?: number;
}

export const agreementState = new Attribute("agreement-state", jsonCodec<AgreementState>());

export function initialState(exportCount: number, startedAtMs: number): AgreementState {
  return {
    exportCount,
    startedAtMs,
    next: { exportNumber: 1, dueAtMs: startedAtMs + EXPORT_INTERVAL_MS },
    booked: 0,
    skipped: 0,
    failures: {},
  };
}

export function describeAgreement(agreementId: string, state: AgreementState) {
  const done = state.booked + state.skipped;
  const issued = state.next ? state.next.exportNumber - 1 : state.exportCount;
  const failedExports = Object.values(state.failures).map(failure => ({
    exportNumber: failure.job.exportNumber,
    round: failure.job.round,
    dueAt: new Date(failure.job.dueAtMs).toISOString(),
    reference: bookingReference(agreementId, failure.job.exportNumber),
    reason: failure.reason,
    kind: failure.kind,
    canSkip: failure.kind !== "ledger-uncertain",
  }));
  return {
    agreementId,
    status: state.completedAtMs === undefined ? "running" : "completed",
    startedAt: new Date(state.startedAtMs).toISOString(),
    completedAt: state.completedAtMs === undefined ? null : new Date(state.completedAtMs).toISOString(),
    exportCount: state.exportCount,
    done,
    booked: state.booked,
    skipped: state.skipped,
    inProgress: issued - done - failedExports.length,
    nextExport: state.next && {
      exportNumber: state.next.exportNumber,
      dueAt: new Date(state.next.dueAtMs).toISOString(),
    },
    failedExports,
  };
}

function getState(context: Context): AgreementState {
  const state = agreementState.get(context);
  if (!state) throw new Error("Missing agreement state");
  return state;
}

function consumeSlot(state: AgreementState, slot: Slot, anchorMs: number): Slot | null {
  state.next = slot.exportNumber < state.exportCount
    ? { exportNumber: slot.exportNumber + 1, dueAtMs: anchorMs + EXPORT_INTERVAL_MS }
    : null;
  return state.next;
}

function allResolved(state: AgreementState): boolean {
  return state.booked + state.skipped === state.exportCount;
}

function failureReason(context: Context): string {
  return context.recoveryError?.detail || "The service attempt failed";
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next due time and launch its export alongside the following timer."
class ScheduleExport implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "ScheduleExport"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  waitFor(context: Context): Wait {
    const { next } = getState(context);
    if (!next) throw new Error("No export slot to schedule");
    const nowMs = Date.now();
    // Dex timers use whole seconds. Round the due timestamp up to that resolution.
    const remainingSeconds = next.dueAtMs <= nowMs
      ? 0
      : Math.ceil(next.dueAtMs / 1_000) - Math.floor(nowMs / 1_000);
    return Wait.until(Timer.byDuration(remainingSeconds * 1_000, "export-due"));
  }

  execute(context: Context, _input: void): StepDecision {
    if (!context.hasTimerFired()) throw new Error("Export timer did not fire");
    const state = getState(context);
    const slot = state.next;
    if (!slot) throw new Error("No export slot to claim");
    const next = consumeSlot(state, slot, slot.dueAtMs);
    const job: ExportJob = { ...slot, round: 1 };
    agreementState.set(context, state);
    if (next) {
      return goToMany(StepMovement.of(ScheduleExport, undefined), StepMovement.of(CollectTakings, job));
    }
    return goTo(CollectTakings, job);
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Load the meter total for the numbered export period."
class CollectTakings implements Step<ExportJob> {
  constructor(private readonly services: ParkingServices) {}

  getStepType() { return "CollectTakings"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordTakingsFailure),
    };
  }

  async execute(context: Context, job: ExportJob): Promise<StepDecision> {
    const amountCents = await this.services.takings(
      context.flowId, job.exportNumber, context.cancellationSignal,
    );
    return goTo(BookExport, { ...job, amountCents, confirmedRejections: 0 });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Book the captured amount using the export's stable ledger reference."
class BookExport implements Step<BookingJob> {
  constructor(private readonly services: ParkingServices) {}

  getStepType() { return "BookExport"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: LEDGER_METHOD_TIMEOUT_MS,
      heartbeatTimeoutMs: LEDGER_METHOD_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 3 * LEDGER_METHOD_TIMEOUT_MS + 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordUncertainBooking),
    };
  }

  async execute(context: Context, job: BookingJob): Promise<StepDecision> {
    const result = await this.services.book(
      context.flowId, job.exportNumber, job.amountCents, context.cancellationSignal,
    );
    if (result.kind === "booked") {
      return goTo(RecordExportOutcome, { kind: "booked", job, bookingId: result.bookingId });
    }
    const confirmedRejections = job.confirmedRejections + 1;
    if (confirmedRejections < REJECTIONS_PER_ROUND) {
      return goTo(BookExport, { ...job, confirmedRejections });
    }
    return goTo(RecordExportOutcome, {
      kind: "failed",
      failure: { kind: "ledger-rejected", job: { ...job, confirmedRejections }, reason: result.reason },
    });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Report a meter takings error after the read retries are exhausted."
class RecordTakingsFailure implements Step<ExportJob> {
  getStepType() { return "RecordTakingsFailure"; }

  execute(context: Context, job: ExportJob): StepDecision {
    return goTo(RecordExportOutcome, {
      kind: "failed",
      failure: { kind: "takings", job, reason: failureReason(context) },
    });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Report an unresolved ledger result for retry with the same reference."
class RecordUncertainBooking implements Step<BookingJob> {
  getStepType() { return "RecordUncertainBooking"; }

  execute(context: Context, job: BookingJob): StepDecision {
    return goTo(RecordExportOutcome, {
      kind: "failed",
      failure: { kind: "ledger-uncertain", job, reason: failureReason(context) },
    });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count a successful export or record its failure for an operator decision."
class RecordExportOutcome implements Step<ExportOutcome> {
  getStepType() { return "RecordExportOutcome"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  execute(context: Context, outcome: ExportOutcome): StepDecision {
    const state = getState(context);
    if (outcome.kind === "booked") {
      state.booked++;
      context.recordEvent("ledger-booked", {
        exportNumber: outcome.job.exportNumber,
        bookingId: outcome.bookingId,
        reference: bookingReference(context.flowId, outcome.job.exportNumber),
      }, jsonCodec());
    } else {
      const { failure } = outcome;
      state.failures[failure.job.exportNumber] = failure;
      context.recordEvent("export-needs-decision", failure, jsonCodec<FailedExport>());
    }
    agreementState.set(context, state);
    if (allResolved(state)) return goTo(FinishAgreement, undefined);
    return deadEnd();
  }
}

// dex:group group-id:finish group-label:"Finish"
// dex:explanation text:"Complete the agreement when every numbered export is booked or skipped."
class FinishAgreement implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "FinishAgreement"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }

  execute(context: Context): StepDecision {
    const state = getState(context);
    if (!allResolved(state)) throw new Error("Agreement still has unresolved exports");
    state.completedAtMs = Date.now();
    agreementState.set(context, state);
    return forceComplete(describeAgreement(context.flowId, state));
  }
}

export interface AdjustNext {
  exportNumber: number;
  action: "run" | "skip";
}

export interface ResolveFailure {
  exportNumber: number;
  round: number;
  action: "retry" | "skip";
}

export type ActionResult = { accepted: true; exportNumber: number } | { accepted: false; reason: string };

export class ParkingTreasuryAgreement implements Flow<void> {
  private readonly scheduleExport = new ScheduleExport();
  private readonly collectTakings: CollectTakings;
  private readonly bookExport: BookExport;
  private readonly recordTakingsFailure = new RecordTakingsFailure();
  private readonly recordUncertainBooking = new RecordUncertainBooking();
  private readonly recordExportOutcome = new RecordExportOutcome();
  private readonly finishAgreement = new FinishAgreement();

  constructor(services: ParkingServices) {
    this.collectTakings = new CollectTakings(services);
    this.bookExport = new BookExport(services);
  }

  getFlowType() { return "ParkingTreasuryAgreement"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.scheduleExport).otherSteps(
      this.collectTakings, this.bookExport, this.recordTakingsFailure, this.recordUncertainBooking,
      this.recordExportOutcome, this.finishAgreement,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [agreementState] };
  }

  @rpc({ lockAttributes: [agreementState.lock()] })
  adjustNext(context: Context, input: AdjustNext): RPCResult<ActionResult> {
    if (input?.action !== "run" && input?.action !== "skip") {
      return { output: { accepted: false, reason: "Expected run or skip" } };
    }
    const state = getState(context);
    const slot = state.next;
    if (!slot || slot.exportNumber !== input.exportNumber) {
      return { output: { accepted: false, reason: "That export is no longer the next slot" } };
    }
    const actionAtMs = Date.now();
    if (actionAtMs >= slot.dueAtMs) {
      return { output: { accepted: false, reason: "The scheduled export is already due" } };
    }
    const next = consumeSlot(state, slot, actionAtMs);
    if (input.action === "skip") state.skipped++;
    agreementState.set(context, state);
    const output = { accepted: true, exportNumber: slot.exportNumber } as const;
    if (input.action === "run") {
      const job = { exportNumber: slot.exportNumber, dueAtMs: actionAtMs, round: 1 };
      if (next) {
        return {
          output, cancelingSteps: [ScheduleExport],
          nextSteps: [StepMovement.of(ScheduleExport, undefined), StepMovement.of(CollectTakings, job)],
        };
      }
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(CollectTakings, job)] };
    }
    if (next) {
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(ScheduleExport, undefined)] };
    }
    if (allResolved(state)) {
      return { output, cancelingSteps: [ScheduleExport], nextSteps: [StepMovement.of(FinishAgreement, undefined)] };
    }
    return {
      output,
      cancelingSteps: [ScheduleExport],
    };
  }

  @rpc({ lockAttributes: [agreementState.lock()] })
  resolveFailure(context: Context, input: ResolveFailure): RPCResult<ActionResult> {
    if ((input?.action !== "skip" && input?.action !== "retry") ||
        !Number.isSafeInteger(input.exportNumber) || input.exportNumber < 1) {
      return { output: { accepted: false, reason: "Expected retry or skip for a numbered export" } };
    }
    const state = getState(context);
    const failure = state.failures[input.exportNumber];
    if (!failure || failure.job.round !== input.round) {
      return { output: { accepted: false, reason: "That failure round is no longer awaiting a decision" } };
    }
    if (input.action === "skip" && failure.kind === "ledger-uncertain") {
      return { output: { accepted: false, reason: "Retry this export to resolve its uncertain booking" } };
    }

    delete state.failures[input.exportNumber];
    const output = { accepted: true, exportNumber: input.exportNumber } as const;
    if (input.action === "skip") {
      state.skipped++;
    }
    agreementState.set(context, state);
    if (input.action === "skip") {
      if (allResolved(state)) return { output, nextSteps: [StepMovement.of(FinishAgreement, undefined)] };
      return { output };
    }
    const round = failure.job.round + 1;
    if (failure.kind === "takings") {
      return { output, nextSteps: [StepMovement.of(CollectTakings, { ...failure.job, round })] };
    }
    return { output, nextSteps: [StepMovement.of(BookExport, { ...failure.job, round, confirmedRejections: 0 })] };
  }
}

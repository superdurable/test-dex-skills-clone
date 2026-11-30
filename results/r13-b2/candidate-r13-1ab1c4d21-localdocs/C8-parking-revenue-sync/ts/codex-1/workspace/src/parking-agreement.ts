import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, forceFail, goTo, goToMany, gracefulComplete, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { ParkingServices } from "./services.js";

export const INTERVAL_MS = 6 * 60 * 60 * 1000;
const LEDGER_TIMEOUT_MS = 2 * 60 * 60 * 1000 + 30_000;
const MAX_REJECTIONS = 3;

export interface StartAgreement {
  totalExports: number;
}

export function validExportCount(count: number, startedAt: number): boolean {
  return Number.isSafeInteger(count) &&
    count > 0 &&
    count <= Math.floor((8.64e15 - startedAt) / INTERVAL_MS);
}

export interface OverrideNext {
  exportNumber: number;
  action: "run-now" | "skip";
}

export interface ResolveFailure {
  exportNumber: number;
  round: number;
  action: "retry" | "skip";
}

type ActionReply = { accepted: true; exportNumber: number } | { accepted: false; reason: string };

interface ExportWork {
  exportNumber: number;
  round: number;
  attempt: number;
  amountCents?: number;
}

interface Failure {
  reason: string;
  kind: "ledger-rejected" | "meter-unavailable" | "booking-unconfirmed";
  rejections: number;
  work: ExportWork;
}

interface ActiveExport {
  scheduledAt: number;
  round: number;
  failure?: Failure;
}

interface AgreementState {
  totalExports: number;
  startedAt: number;
  assigned: number;
  nextDueAt: number | null;
  override?: OverrideNext & { acceptedAt: number };
  booked: number;
  skipped: number;
  active: Record<number, ActiveExport>;
  completedAt?: number;
}

type ExportResult =
  | { exportNumber: number; kind: "booked"; bookingId: string }
  | { exportNumber: number; kind: "failed"; failure: Failure };

export const agreementState = new Attribute("agreement-state", jsonCodec<AgreementState>());
const overrideSignal = new Channel("schedule-override", jsonCodec<{ exportNumber: number }>());
const stateLock = agreementState.lock();
const stateWrite: StepOptions = { executeLockAttributes: [stateLock] };

function readState(context: Context): AgreementState {
  const state = agreementState.get(context);
  if (state === undefined) throw new Error("Agreement state is missing");
  return state;
}

function readyToFinish(state: AgreementState): boolean {
  return state.booked + state.skipped === state.totalExports;
}

// dex:group group-id:schedule group-label:"Schedule exports"
// dex:explanation text:"Anchor the first export to the agreement start."
class InitializeAgreement implements Step<StartAgreement> {
  getStepType() { return "InitializeAgreement"; }

  getStepOptions(): StepOptions { return stateWrite; }

  execute(context: Context, input: StartAgreement): StepDecision {
    const startedAt = context.flowStartedAt.getTime();
    if (!input || !validExportCount(input.totalExports, startedAt)) {
      return forceFail("Total exports must be a positive integer within the supported date range");
    }
    agreementState.set(context, {
      totalExports: input.totalExports,
      startedAt,
      assigned: 0,
      nextDueAt: startedAt + INTERVAL_MS,
      booked: 0,
      skipped: 0,
      active: {},
    });
    return goTo(ScheduleExport, undefined);
  }
}

// dex:group group-id:schedule group-label:"Schedule exports"
// dex:explanation text:"Assign the next export when its timer fires or an operator overrides it."
class ScheduleExport implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "ScheduleExport"; }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [stateLock],
      executeLoadChannels: [overrideSignal],
    };
  }

  waitFor(context: Context): Wait {
    const { nextDueAt } = readState(context);
    if (nextDueAt === null) throw new Error("No export remains to schedule");
    const delayMs = Math.max(0, Math.ceil((nextDueAt - Date.now()) / 1000) * 1000);
    return Wait.anyOf(Timer.byDuration(delayMs, "export-due"), overrideSignal.forOne());
  }

  execute(context: Context): StepDecision {
    const state = readState(context);
    if (state.nextDueAt === null) throw new Error("No export remains to schedule");

    // A Timer may win while an override is committing. Its Execute holds the
    // admission lock, honors the accepted override, and removes any unused wake-up.
    for (const message of overrideSignal.pendingMessages(context)) {
      overrideSignal.delete(context, message.messageId);
    }

    const exportNumber = ++state.assigned;
    const scheduledAt = state.override?.acceptedAt ?? state.nextDueAt;
    const skip = state.override?.action === "skip";
    delete state.override;
    const hasNext = exportNumber < state.totalExports;
    state.nextDueAt = hasNext ? scheduledAt + INTERVAL_MS : null;

    if (skip) {
      state.skipped++;
      agreementState.set(context, state);
      if (hasNext) return goTo(ScheduleExport, undefined);
      if (readyToFinish(state)) return goTo(FinishAgreement, undefined);
      return deadEnd();
    }

    state.active[exportNumber] = { scheduledAt, round: 1 };
    agreementState.set(context, state);
    const work: ExportWork = { exportNumber, round: 1, attempt: 1 };
    if (hasNext) {
      return goToMany(StepMovement.of(ScheduleExport, undefined), StepMovement.of(ReadTakings, work));
    }
    return goTo(ReadTakings, work);
  }
}

// dex:group group-id:export group-label:"Book an export"
// dex:explanation text:"Read the meter takings for this export and pass the amount to the booking Step."
class ReadTakings implements Step<ExportWork> {
  constructor(private readonly services: ParkingServices) {}

  getStepType() { return "ReadTakings"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordTechnicalFailure),
    };
  }

  async execute(context: Context, work: ExportWork): Promise<StepDecision> {
    const amountCents = await this.services.getTakings(
      context.flowId, work.exportNumber, context.cancellationSignal,
    );
    return goTo(BookExport, { ...work, amountCents });
  }
}

// dex:group group-id:export group-label:"Book an export"
// dex:explanation text:"Book the checkpointed amount using the same ledger reference on every attempt."
class BookExport implements Step<ExportWork> {
  constructor(private readonly services: ParkingServices) {}

  getStepType() { return "BookExport"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: LEDGER_TIMEOUT_MS,
      heartbeatTimeoutMs: LEDGER_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3, totalDurationMs: INTERVAL_MS + 5 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordTechnicalFailure),
    };
  }

  async execute(context: Context, work: ExportWork): Promise<StepDecision> {
    if (work.amountCents === undefined) throw new Error("Booking has no checkpointed meter amount");
    const result = await this.services.bookTakings(
      context.flowId, work.exportNumber, work.amountCents, context.cancellationSignal,
    );
    if (result.kind === "booked") {
      return goTo(RecordExportResult, { exportNumber: work.exportNumber, ...result });
    }
    if (work.attempt < MAX_REJECTIONS) {
      return goTo(BookExport, { ...work, attempt: work.attempt + 1 });
    }
    return goTo(RecordExportResult, {
      exportNumber: work.exportNumber,
      kind: "failed",
      failure: { kind: "ledger-rejected", reason: result.reason, rejections: work.attempt, work },
    });
  }
}

// dex:group group-id:export group-label:"Book an export"
// dex:explanation text:"Report exhausted infrastructure retries and identify unconfirmed bookings."
class RecordTechnicalFailure implements Step<ExportWork> {
  getStepType() { return "RecordTechnicalFailure"; }

  execute(context: Context, work: ExportWork): StepDecision {
    return goTo(RecordExportResult, {
      exportNumber: work.exportNumber,
      kind: "failed",
      failure: {
        kind: work.amountCents === undefined ? "meter-unavailable" : "booking-unconfirmed",
        reason: (context.recoveryError?.detail || "Service call did not complete").slice(0, 1000),
        rejections: work.attempt - 1,
        work,
      },
    });
  }
}

// dex:group group-id:export group-label:"Book an export"
// dex:explanation text:"Record the booking or make the failed export visible for an operator decision."
class RecordExportResult implements Step<ExportResult> {
  getStepType() { return "RecordExportResult"; }

  getStepOptions(): StepOptions { return stateWrite; }

  execute(context: Context, result: ExportResult): StepDecision {
    const state = readState(context);
    if (result.kind === "booked") {
      delete state.active[result.exportNumber];
      state.booked++;
    } else {
      state.active[result.exportNumber].failure = result.failure;
    }
    agreementState.set(context, state);
    if (readyToFinish(state)) return goTo(FinishAgreement, undefined);
    return deadEnd();
  }
}

// dex:group group-id:finish group-label:"Finish agreement"
// dex:explanation text:"Close after the final slot and all outstanding booking decisions are settled."
class FinishAgreement implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "FinishAgreement"; }

  getStepOptions(): StepOptions { return stateWrite; }

  execute(context: Context): StepDecision {
    const state = readState(context);
    state.completedAt = context.firstAttemptAt.getTime();
    agreementState.set(context, state);
    return gracefulComplete({ totalExports: state.totalExports, booked: state.booked, skipped: state.skipped });
  }
}

export class ParkingAgreement implements Flow<StartAgreement> {
  private readonly initializeAgreement = new InitializeAgreement();
  private readonly scheduleExport = new ScheduleExport();
  private readonly readTakings: ReadTakings;
  private readonly bookExport: BookExport;
  private readonly recordExportResult = new RecordExportResult();
  private readonly recordTechnicalFailure = new RecordTechnicalFailure();
  private readonly finishAgreement = new FinishAgreement();

  constructor(services: ParkingServices) {
    this.readTakings = new ReadTakings(services);
    this.bookExport = new BookExport(services);
  }

  getFlowType() { return "ParkingAgreement"; }

  getSteps(): StepList<StartAgreement> {
    return StepList.startStep(this.initializeAgreement).otherSteps(
      this.scheduleExport, this.readTakings, this.bookExport, this.recordExportResult,
      this.recordTechnicalFailure, this.finishAgreement,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [agreementState], channels: [overrideSignal] };
  }

  @rpc({ lockAttributes: [stateLock] })
  overrideNext(context: Context, input: OverrideNext): RPCResult<ActionReply> {
    if (input?.action !== "run-now" && input?.action !== "skip") {
      return { output: { accepted: false, reason: "Expected a run-now or skip action" } };
    }
    const state = agreementState.get(context);
    if (state === undefined) return { output: { accepted: false, reason: "Agreement is initializing" } };

    const acceptedAt = Date.now();
    if (state.override || state.nextDueAt === null || input.exportNumber !== state.assigned + 1) {
      return { output: { accepted: false, reason: "This export is no longer available to override" } };
    }
    if (acceptedAt >= state.nextDueAt) {
      return { output: { accepted: false, reason: "This export is already due" } };
    }

    state.override = { ...input, acceptedAt };
    agreementState.set(context, state);
    overrideSignal.publish(context, { exportNumber: input.exportNumber });
    return { output: { accepted: true, exportNumber: input.exportNumber } };
  }

  @rpc({ lockAttributes: [stateLock] })
  resolveFailure(context: Context, input: ResolveFailure): RPCResult<ActionReply> {
    if (input?.action !== "retry" && input?.action !== "skip") {
      return { output: { accepted: false, reason: "Expected a retry or skip action" } };
    }
    const state = agreementState.get(context);
    const entry = state?.active[input.exportNumber];
    if (!state || !entry?.failure || entry.round !== input.round) {
      return { output: { accepted: false, reason: "This failure round is no longer awaiting a decision" } };
    }

    const output: ActionReply = { accepted: true, exportNumber: input.exportNumber };
    if (input.action === "skip") {
      if (entry.failure.kind === "booking-unconfirmed") {
        return { output: { accepted: false, reason: "Retry to reconcile this unconfirmed booking with the ledger" } };
      }
      delete state.active[input.exportNumber];
      state.skipped++;
      agreementState.set(context, state);
      if (readyToFinish(state)) return { output, nextSteps: [StepMovement.of(FinishAgreement, undefined)] };
      return { output };
    }

    const work: ExportWork = { ...entry.failure.work, attempt: 1, round: ++entry.round };
    delete entry.failure;
    agreementState.set(context, state);
    if (work.amountCents === undefined) return { output, nextSteps: [StepMovement.of(ReadTakings, work)] };
    return { output, nextSteps: [StepMovement.of(BookExport, work)] };
  }
}

export function agreementStatus(state: AgreementState) {
  const remaining = Object.entries(state.active).map(([number, item]) => ({
    exportNumber: Number(number),
    scheduledAt: new Date(item.scheduledAt).toISOString(),
    round: item.round,
    failure: item.failure,
  }));

  return {
    status: state.completedAt !== undefined ? "completed" : state.nextDueAt === null ? "draining" : "scheduling",
    startedAt: new Date(state.startedAt).toISOString(),
    completedAt: state.completedAt === undefined ? null : new Date(state.completedAt).toISOString(),
    totalExports: state.totalExports,
    assigned: state.assigned,
    done: state.booked + state.skipped,
    booked: state.booked,
    skipped: state.skipped,
    nextExport: state.nextDueAt === null ? null : {
      exportNumber: state.assigned + 1,
      dueAt: new Date(state.nextDueAt).toISOString(),
      pendingOverride: state.override?.action ?? null,
    },
    inFlight: remaining.filter((item) => !item.failure).map(({ exportNumber, scheduledAt, round }) =>
      ({ exportNumber, scheduledAt, round })),
    failedExports: remaining.flatMap(({ exportNumber, scheduledAt, round, failure }) => failure ? [{
      exportNumber, scheduledAt, round, kind: failure.kind, reason: failure.reason,
      rejections: failure.rejections, canSkip: failure.kind !== "booking-unconfirmed",
    }] : []),
  };
}

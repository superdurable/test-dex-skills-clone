import {
  Attribute, Channel, ChannelMap, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, doubleCodec, forceFail, goTo, goToMany, gracefulComplete, jsonCodec, rpc, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { LedgerService, TakingsService } from "./services.js";

const SIX_HOURS_MS = 6 * 60 * 60_000;
const EXPORT_TIMEOUT_MS = 2 * 60 * 60_000; // an export may take up to 2 hours
const EXPORT_TRIES = 3;
// 3 tries of up to 2 hours each, plus backoff
const EXPORT_RETRY_BUDGET_MS = EXPORT_TRIES * EXPORT_TIMEOUT_MS + 30 * 60_000;

// ---------------------------------------------------------------- types

export interface AgreementStart {
  readonly totalExports: number;
}

export interface FailedExport {
  readonly exportNumber: number;
  readonly reason: string;
  /** Operator decision already recorded for this failed export, not yet applied. */
  readonly decision?: "retry" | "skip";
}

export interface AgreementProgress {
  readonly totalExports: number;
  /** Exports whose slot has passed: run, started, or skipped by the operator. */
  readonly scheduledExports: number;
  /** Operator commands accepted but not yet consumed by the schedule. */
  readonly queuedCommands: number;
  readonly bookedExports: number;
  readonly skippedNextExports: number;
  readonly skippedFailedExports: number;
  readonly bookedCents: number;
  readonly failedExports: readonly FailedExport[];
}

export interface AgreementStatus extends AgreementProgress {
  /** Exports that are finished: booked or skipped. */
  readonly doneExports: number;
  readonly finished: boolean;
}

interface NextSlot {
  readonly nextExport: number;
  /** Takings are summed after this marker (the last export that closed a window). */
  readonly windowStart: number;
}

interface ExportRequest {
  readonly exportNumber: number;
  readonly fromExport: number;
}

interface ExportBooked {
  readonly exportNumber: number;
  readonly amountCents: number;
}

interface FailureNotice {
  readonly request: ExportRequest;
  readonly reason: string;
}

const progressCodec = jsonCodec<AgreementProgress>({
  typeName: "AgreementProgress",
  decode: (value) => value as AgreementProgress,
});
const startCodec = jsonCodec<AgreementStart>({
  typeName: "AgreementStart",
  decode: (value) => {
    const total = (value as Partial<AgreementStart>).totalExports;
    if (typeof total !== "number" || !Number.isInteger(total)) throw new TypeError("totalExports must be an integer");
    return { totalExports: total };
  },
});
const nextSlotCodec = jsonCodec<NextSlot>({ typeName: "NextSlot", decode: (v) => v as NextSlot });
const exportRequestCodec = jsonCodec<ExportRequest>({ typeName: "ExportRequest", decode: (v) => v as ExportRequest });
const exportBookedCodec = jsonCodec<ExportBooked>({ typeName: "ExportBooked", decode: (v) => v as ExportBooked });
const failureNoticeCodec = jsonCodec<FailureNotice>({ typeName: "FailureNotice", decode: (v) => v as FailureNotice });

// ------------------------------------------------------ durable state

/** All counters and the list of failed exports; every writer holds its lock. */
const progress = new Attribute("agreement-progress", progressCodec);
/** Operator commands for the next export: "export-now" or "skip-next". */
const nextExportCommands = new Channel("next-export-commands", stringCodec);
/** Operator decisions per failed export, keyed by export number: "retry" or "skip". */
const failedExportDecisions = new ChannelMap("failed-export-decisions", stringCodec);

export function exportReference(flowId: string, exportNumber: number): string {
  return `${flowId}:export-${exportNumber}`;
}

function toStatus(p: AgreementProgress): AgreementStatus {
  const doneExports = p.bookedExports + p.skippedNextExports + p.skippedFailedExports;
  return { ...p, doneExports, finished: doneExports === p.totalExports };
}

// ---------------------------------------------------------------- steps

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Open the sync agreement and start its first 6-hour wait."
class OpenAgreement implements Step<AgreementStart> {
  public readonly inputCodec = startCodec;

  public getStepType(): string {
    return "OpenAgreement";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  public execute(context: Context, start: AgreementStart): StepDecision {
    if (start.totalExports < 1) {
      return forceFail("totalExports must be at least 1");
    }
    progress.set(context, {
      totalExports: start.totalExports,
      scheduledExports: 0,
      queuedCommands: 0,
      bookedExports: 0,
      skippedNextExports: 0,
      skippedFailedExports: 0,
      bookedCents: 0,
      failedExports: [],
    });
    return goTo(AwaitNextExport, { nextExport: 1, windowStart: 0 });
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours or an operator command, then start or skip the next export without waiting for it to finish."
class AwaitNextExport implements Step<NextSlot> {
  public readonly inputCodec = nextSlotCodec;

  public getStepType(): string {
    return "AwaitNextExport";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  // A fresh Timer on every loop: the rhythm restarts from an operator command,
  // and is untouched by how long an export takes because exports run in parallel.
  public waitFor(_context: Context, _slot: NextSlot): Wait {
    return Wait.anyOf(Timer.byDuration(SIX_HOURS_MS, "next-export-due"), nextExportCommands.forOne());
  }

  public execute(context: Context, slot: NextSlot): StepDecision {
    const commands = nextExportCommands.results(context);
    const skip = commands[0] === "skip-next";
    const p = progress.get(context)!;
    const isLast = slot.nextExport >= p.totalExports;
    progress.set(context, {
      ...p,
      scheduledExports: slot.nextExport,
      queuedCommands: p.queuedCommands - commands.length,
      skippedNextExports: p.skippedNextExports + (skip ? 1 : 0),
    });
    const request: ExportRequest = { exportNumber: slot.nextExport, fromExport: slot.windowStart };
    // A skipped export closes no window: its takings roll into the next export.
    const following: NextSlot = {
      nextExport: slot.nextExport + 1,
      windowStart: skip ? slot.windowStart : slot.nextExport,
    };
    if (skip && isLast) {
      return goTo(CloseAgreement, slot.nextExport);
    }
    if (skip) {
      return goTo(AwaitNextExport, following);
    }
    if (isLast) {
      return goToMany(StepMovement.of(ExportTakings, request), StepMovement.of(CloseAgreement, slot.nextExport));
    }
    return goToMany(StepMovement.of(ExportTakings, request), StepMovement.of(AwaitNextExport, following));
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger under a fixed reference."
class ExportTakings implements Step<ExportRequest> {
  public readonly inputCodec = exportRequestCodec;

  public constructor(
    private readonly takings: TakingsService,
    private readonly ledger: LedgerService,
  ) {}

  public getStepType(): string {
    return "ExportTakings";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: EXPORT_TIMEOUT_MS,
      heartbeatTimeoutMs: EXPORT_TIMEOUT_MS,
      executeRetry: { maximumAttempts: EXPORT_TRIES, totalDurationMs: EXPORT_RETRY_BUDGET_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  public async execute(context: AsyncContext, request: ExportRequest): Promise<StepDecision> {
    const signal = context.cancellationSignal;
    const amountCents = await this.takings.sumTakings(
      { fromExport: request.fromExport, toExport: request.exportNumber },
      signal,
    );
    // Same reference on every try and on every operator retry: booked exactly once.
    await this.ledger.book({ reference: exportReference(context.flowId, request.exportNumber), amountCents }, signal);
    return goTo(RecordExportBooked, { exportNumber: request.exportNumber, amountCents });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count the booked export; this Step holds the progress lock only briefly."
class RecordExportBooked implements Step<ExportBooked> {
  public readonly inputCodec = exportBookedCodec;

  public getStepType(): string {
    return "RecordExportBooked";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  public execute(context: Context, booked: ExportBooked): StepDecision {
    const p = progress.get(context)!;
    progress.set(context, {
      ...p,
      bookedExports: p.bookedExports + 1,
      bookedCents: p.bookedCents + booked.amountCents,
    });
    return deadEnd();
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record which export failed and why, so the on-call operator can see it."
class RecordExportFailure implements Step<ExportRequest> {
  public readonly inputCodec = exportRequestCodec;

  public getStepType(): string {
    return "RecordExportFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  public execute(context: Context, request: ExportRequest): StepDecision {
    const reason = context.recoveryError?.detail ?? "unknown error";
    const p = progress.get(context)!;
    progress.set(context, {
      ...p,
      failedExports: [
        ...p.failedExports.filter((failed) => failed.exportNumber !== request.exportNumber),
        { exportNumber: request.exportNumber, reason },
      ],
    });
    return goTo(AwaitFailedExportDecision, { request, reason });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this one failed export, then apply the decision."
class AwaitFailedExportDecision implements Step<FailureNotice> {
  public readonly inputCodec = failureNoticeCodec;

  public getStepType(): string {
    return "AwaitFailedExportDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  public waitFor(_context: Context, notice: FailureNotice): Wait {
    return Wait.until(failedExportDecisions.forOne(String(notice.request.exportNumber)));
  }

  public execute(context: Context, notice: FailureNotice): StepDecision {
    const [decision] = failedExportDecisions.results(context, String(notice.request.exportNumber));
    const p = progress.get(context)!;
    const remaining = p.failedExports.filter((failed) => failed.exportNumber !== notice.request.exportNumber);
    if (decision === "retry") {
      progress.set(context, { ...p, failedExports: remaining });
      return goTo(ExportTakings, notice.request);
    }
    progress.set(context, {
      ...p,
      failedExports: remaining,
      skippedFailedExports: p.skippedFailedExports + 1,
    });
    return deadEnd();
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Ask Dex to close the agreement once every export and every failed-export decision has finished."
class CloseAgreement implements Step<number> {
  public readonly inputCodec = doubleCodec;

  public getStepType(): string {
    return "CloseAgreement";
  }

  public execute(_context: Context, lastExport: number): StepDecision {
    return gracefulComplete(`last export ${lastExport} scheduled`);
  }
}

// ----------------------------------------------------------------- flow

export class ParkingTreasurySyncFlow implements Flow<AgreementStart> {
  private readonly openAgreement = new OpenAgreement();
  private readonly awaitNextExport = new AwaitNextExport();
  private readonly exportTakings: ExportTakings;
  private readonly recordExportBooked = new RecordExportBooked();
  private readonly recordExportFailure = new RecordExportFailure();
  private readonly awaitFailedExportDecision = new AwaitFailedExportDecision();
  private readonly closeAgreement = new CloseAgreement();

  public constructor(takings: TakingsService, ledger: LedgerService) {
    this.exportTakings = new ExportTakings(takings, ledger);
  }

  public getFlowType(): string {
    return "ParkingTreasurySyncFlow";
  }

  public getSteps(): StepList<AgreementStart> {
    return StepList.startStep(this.openAgreement).otherSteps(
      this.awaitNextExport,
      this.exportTakings,
      this.recordExportBooked,
      this.recordExportFailure,
      this.awaitFailedExportDecision,
      this.closeAgreement,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress], channels: [nextExportCommands, failedExportDecisions] };
  }

  @rpc({ outputCodec: stringCodec, lockAttributes: [progress.lock()] })
  public requestExportNow(context: Context): RPCResult<string> {
    return { output: this.queueCommand(context, "export-now") };
  }

  @rpc({ outputCodec: stringCodec, lockAttributes: [progress.lock()] })
  public requestSkipNextExport(context: Context): RPCResult<string> {
    return { output: this.queueCommand(context, "skip-next") };
  }

  @rpc({ inputCodec: doubleCodec, outputCodec: stringCodec, lockAttributes: [progress.lock()] })
  public retryFailedExport(context: Context, exportNumber: number): RPCResult<string> {
    return { output: this.decideFailedExport(context, exportNumber, "retry") };
  }

  @rpc({ inputCodec: doubleCodec, outputCodec: stringCodec, lockAttributes: [progress.lock()] })
  public skipFailedExport(context: Context, exportNumber: number): RPCResult<string> {
    return { output: this.decideFailedExport(context, exportNumber, "skip") };
  }

  @rpc({ outputCodec: progressCodec })
  public getAgreementProgress(context: Context): RPCResult<AgreementProgress> {
    return { output: progress.get(context)! };
  }

  private queueCommand(context: Context, command: "export-now" | "skip-next"): string {
    const p = progress.get(context);
    if (p === undefined) return "rejected: agreement not open yet";
    if (p.scheduledExports + p.queuedCommands >= p.totalExports) {
      return "rejected: every export is already scheduled";
    }
    progress.set(context, { ...p, queuedCommands: p.queuedCommands + 1 });
    nextExportCommands.publish(context, command);
    return "accepted";
  }

  private decideFailedExport(context: Context, exportNumber: number, decision: "retry" | "skip"): string {
    const p = progress.get(context);
    const failed = p?.failedExports.find((entry) => entry.exportNumber === exportNumber);
    if (p === undefined || failed === undefined) return `rejected: export ${exportNumber} is not waiting for a decision`;
    if (failed.decision !== undefined) return `rejected: export ${exportNumber} already has decision ${failed.decision}`;
    progress.set(context, {
      ...p,
      failedExports: p.failedExports.map((entry) => (entry.exportNumber === exportNumber ? { ...entry, decision } : entry)),
    });
    failedExportDecisions.publish(context, String(exportNumber), decision);
    return "accepted";
  }
}

export { toStatus, progress as progressAttribute };

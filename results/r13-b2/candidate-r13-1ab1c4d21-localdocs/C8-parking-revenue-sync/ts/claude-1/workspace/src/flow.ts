import {
  Attribute, ChannelMap, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, rpc, stringCodec, voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { bookTakings, fetchTakings } from "./services.js";

export const EXPORT_INTERVAL_MS = 6 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

export interface AgreementInput { readonly totalExports: number }
export interface FailedExport { readonly exportNumber: number; readonly reason: string; readonly decision?: "retry" | "skip" }
export interface AgreementState {
  readonly totalExports: number;
  readonly nextExport: number;           // next export number to be scheduled (1-based)
  readonly nextDueMs: number;            // epoch ms of the next scheduled export
  readonly inflight: readonly number[];  // exports running or retrying
  readonly failed: readonly FailedExport[]; // exports waiting for an operator decision
  readonly bookedCount: number;
  readonly skippedExports: readonly number[];
  readonly bookings: Readonly<Record<string, string>>; // export number -> ledger booking id
}
export interface ExportRef { readonly exportNumber: number }
export interface BookedRef extends ExportRef { readonly bookingId: string }
export interface ActionResult { readonly ok: boolean; readonly message: string; readonly exportNumber?: number }

const passthrough = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (v) => v as T });
const stateCodec = passthrough<AgreementState>("AgreementState");
const inputCodec = passthrough<AgreementInput>("AgreementInput");
const exportCodec = passthrough<ExportRef>("ExportRef");
const bookedCodec = passthrough<BookedRef>("BookedRef");
const actionCodec = passthrough<ActionResult>("ActionResult");
const decisionRequestCodec = passthrough<{ exportNumber: number; decision: "retry" | "skip" }>("DecisionRequest");

export const agreementState = new Attribute("agreement-state", stateCodec);
const decisions = new ChannelMap("export-decisions", stringCodec);
const stateLock = agreementState.lock();

function doneCount(s: AgreementState): number { return s.bookedCount + s.skippedExports.length; }

// Ends the agreement after its last export once nothing is running or waiting for a decision.
function settle(s: AgreementState): StepDecision {
  if (s.nextExport > s.totalExports && s.inflight.length === 0 && s.failed.length === 0) {
    return gracefulComplete({ booked: s.bookedCount, skipped: s.skippedExports.length });
  }
  return deadEnd();
}

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Records the agreement and the time of its first export."
class StartAgreement implements Step<AgreementInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartAgreement"; }
  public execute(context: Context, input: AgreementInput): StepDecision {
    agreementState.set(context, {
      totalExports: input.totalExports, nextExport: 1,
      nextDueMs: context.flowStartedAt.getTime() + EXPORT_INTERVAL_MS,
      inflight: [], failed: [], bookedCount: 0, skippedExports: [], bookings: {},
    });
    return goTo(AwaitNextExport, undefined);
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Waits for the next 6-hour mark, then starts that export without waiting for it."
class AwaitNextExport implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitNextExport"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [stateLock] }; }
  public waitFor(context: Context): Wait {
    const state = agreementState.get(context)!;
    const remaining = Math.max(0, Math.ceil((state.nextDueMs - Date.now()) / 1000)) * 1000; // whole seconds
    return Wait.until(Timer.byDuration(remaining, "next-export"));
  }
  public execute(context: Context): StepDecision {
    const state = agreementState.get(context)!;
    const exportNumber = state.nextExport;
    // The next due time advances from the previous due time, never from how long this export takes.
    agreementState.set(context, {
      ...state, nextExport: exportNumber + 1, nextDueMs: state.nextDueMs + EXPORT_INTERVAL_MS,
      inflight: [...state.inflight, exportNumber],
    });
    const run = StepMovement.of(ExportTakings, { exportNumber });
    if (exportNumber >= state.totalExports) return goTo(ExportTakings, { exportNumber });
    return goToMany(run, StepMovement.of(AwaitNextExport, undefined));
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sums the takings of one export and books them in the ledger under a stable reference."
class ExportTakings implements Step<ExportRef> {
  public readonly inputCodec = exportCodec;
  public getStepType(): string { return "ExportTakings"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 3 * HOUR_MS,
      heartbeatTimeoutMs: 3 * HOUR_MS,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 1000, totalDurationMs: 24 * HOUR_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordFailure),
    };
  }
  public async execute(context: AsyncContext, input: ExportRef): Promise<StepDecision> {
    const limit = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(2 * HOUR_MS + 10 * 60_000)]);
    const amount = await fetchTakings(context.flowId, input.exportNumber, limit);
    const bookingId = await bookTakings(
      `${context.flowId}:export:${input.exportNumber}`, context.flowId, input.exportNumber, amount, limit,
    );
    return goTo(RecordBooked, { exportNumber: input.exportNumber, bookingId });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Counts a booked export and ends the agreement when nothing is left."
class RecordBooked implements Step<BookedRef> {
  public readonly inputCodec = bookedCodec;
  public getStepType(): string { return "RecordBooked"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [stateLock] }; }
  public execute(context: Context, input: BookedRef): StepDecision {
    const s = agreementState.get(context)!;
    const next: AgreementState = {
      ...s, inflight: s.inflight.filter((n) => n !== input.exportNumber), bookedCount: s.bookedCount + 1,
      bookings: { ...s.bookings, [input.exportNumber]: input.bookingId },
    };
    agreementState.set(context, next);
    return settle(next);
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Shows the failed export and its reason to the on-call operator."
class RecordFailure implements Step<ExportRef> {
  public readonly inputCodec = exportCodec;
  public getStepType(): string { return "RecordFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [stateLock] }; }
  public execute(context: Context, input: ExportRef): StepDecision {
    const s = agreementState.get(context)!;
    const reason = context.recoveryError?.detail ?? "unknown error";
    agreementState.set(context, {
      ...s, inflight: s.inflight.filter((n) => n !== input.exportNumber),
      failed: [...s.failed.filter((f) => f.exportNumber !== input.exportNumber), { exportNumber: input.exportNumber, reason }],
    });
    return goTo(AwaitDecision, input);
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Waits for the operator to retry or skip this failed export, then acts on it."
class AwaitDecision implements Step<ExportRef> {
  public readonly inputCodec = exportCodec;
  public getStepType(): string { return "AwaitDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [stateLock] }; }
  public waitFor(_context: Context, input: ExportRef): Wait {
    return Wait.until(decisions.forOne(String(input.exportNumber)));
  }
  public execute(context: Context, input: ExportRef): StepDecision {
    const s = agreementState.get(context)!;
    const [decision] = decisions.results(context, String(input.exportNumber));
    const failed = s.failed.filter((f) => f.exportNumber !== input.exportNumber);
    if (decision === "retry") {
      agreementState.set(context, { ...s, failed, inflight: [...s.inflight, input.exportNumber] });
      return goTo(ExportTakings, input);
    }
    const next: AgreementState = { ...s, failed, skippedExports: [...s.skippedExports, input.exportNumber] };
    agreementState.set(context, next);
    return settle(next);
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Ends the agreement when an operator skip was the last thing outstanding."
class CheckCompletion implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "CheckCompletion"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [stateLock] }; }
  public execute(context: Context): StepDecision { return settle(agreementState.get(context)!); }
}

export class ParkingTreasuryFlow implements Flow<AgreementInput> {
  private readonly startAgreement = new StartAgreement();
  private readonly awaitNextExport = new AwaitNextExport();
  private readonly exportTakings = new ExportTakings();
  private readonly recordBooked = new RecordBooked();
  private readonly recordFailure = new RecordFailure();
  private readonly awaitDecision = new AwaitDecision();
  private readonly checkCompletion = new CheckCompletion();

  public getFlowType(): string { return "ParkingTreasuryFlow"; }
  public getSteps(): StepList<AgreementInput> {
    return StepList.startStep(this.startAgreement).otherSteps(
      this.awaitNextExport, this.exportTakings, this.recordBooked, this.recordFailure,
      this.awaitDecision, this.checkCompletion,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [agreementState], channels: [decisions] };
  }

  // Run the next export now; the 6-hour rhythm restarts from this moment.
  @rpc({ outputCodec: actionCodec, lockAttributes: [stateLock] })
  public runNextExportNow(context: Context): RPCResult<ActionResult> {
    const s = agreementState.get(context);
    if (!s || s.nextExport > s.totalExports) return { output: { ok: false, message: "no export left to schedule" } };
    const exportNumber = s.nextExport;
    agreementState.set(context, {
      ...s, nextExport: exportNumber + 1, nextDueMs: Date.now() + EXPORT_INTERVAL_MS, inflight: [...s.inflight, exportNumber],
    });
    const nextSteps: StepMovement<any>[] = [StepMovement.of(ExportTakings, { exportNumber })];
    if (exportNumber < s.totalExports) nextSteps.push(StepMovement.of(AwaitNextExport, undefined));
    return { output: { ok: true, message: "export started", exportNumber }, nextSteps, cancelingSteps: [AwaitNextExport] };
  }

  // Skip the next export; it counts as that export and the rhythm restarts from this moment.
  @rpc({ outputCodec: actionCodec, lockAttributes: [stateLock] })
  public skipNextExport(context: Context): RPCResult<ActionResult> {
    const s = agreementState.get(context);
    if (!s || s.nextExport > s.totalExports) return { output: { ok: false, message: "no export left to skip" } };
    const exportNumber = s.nextExport;
    agreementState.set(context, {
      ...s, nextExport: exportNumber + 1, nextDueMs: Date.now() + EXPORT_INTERVAL_MS,
      skippedExports: [...s.skippedExports, exportNumber],
    });
    const next = exportNumber < s.totalExports
      ? StepMovement.of(AwaitNextExport, undefined) : StepMovement.of(CheckCompletion, undefined);
    return { output: { ok: true, message: "export skipped", exportNumber }, nextSteps: [next], cancelingSteps: [AwaitNextExport] };
  }

  // Decide one failed export. Claimed under the state lock so only one decision counts.
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: actionCodec, lockAttributes: [stateLock] })
  public resolveFailedExport(context: Context, input: { exportNumber: number; decision: "retry" | "skip" }): RPCResult<ActionResult> {
    const s = agreementState.get(context);
    const entry = s?.failed.find((f) => f.exportNumber === input.exportNumber);
    if (!s || !entry) return { output: { ok: false, message: "export is not waiting for a decision", exportNumber: input.exportNumber } };
    if (entry.decision) return { output: { ok: false, message: `already decided: ${entry.decision}`, exportNumber: input.exportNumber } };
    agreementState.set(context, {
      ...s, failed: s.failed.map((f) => (f.exportNumber === input.exportNumber ? { ...f, decision: input.decision } : f)),
    });
    decisions.publish(context, String(input.exportNumber), input.decision);
    return { output: { ok: true, message: `${input.decision} accepted`, exportNumber: input.exportNumber } };
  }
}

export function summarize(s: AgreementState) {
  return {
    totalExports: s.totalExports,
    exportsDone: doneCount(s),
    booked: s.bookedCount,
    skipped: s.skippedExports,
    scheduled: s.nextExport - 1,
    nextExport: s.nextExport <= s.totalExports ? s.nextExport : null,
    nextDueAt: s.nextExport <= s.totalExports ? new Date(s.nextDueMs).toISOString() : null,
    inProgress: s.inflight,
    failedAwaitingDecision: s.failed,
  };
}

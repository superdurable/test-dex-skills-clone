import {
  Attribute, Channel, ChannelMap, ExecuteFailure, StepList, StepMovement, StepRef, Timer, Wait,
  goToMany, goTo, deadEnd, gracefulComplete, jsonCodec, rpc, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

export const EXPORT_INTERVAL_MS = 6 * 60 * 60_000;
const HOUR = 60 * 60_000;

export interface AgreementInput { readonly agreementId: string; readonly totalExports: number }
export interface FailedExport { readonly exportNumber: number; readonly reason: string; readonly failedAt: string; readonly decided?: "retry" | "skip" }
export interface AgreementState {
  readonly agreementId: string;
  readonly totalExports: number;
  /** Next export number the schedule will start (totalExports+1 = all started). */
  readonly nextExport: number;
  /** Absolute time (epoch ms) of the next scheduled export. */
  readonly nextDueMs: number;
  readonly booked: number;
  /** Exports skipped by an operator (before running or after a failure). */
  readonly skipped: number;
  readonly failed: readonly FailedExport[];
  readonly finished: boolean;
}
export interface ExportRef { readonly exportNumber: number }
export interface BookedRef { readonly exportNumber: number; readonly bookingId: string }
export type ControlAction = "now" | "skip";
export interface DecisionResult { readonly accepted: boolean; readonly message: string }

const inputCodec = jsonCodec<AgreementInput>({ typeName: "AgreementInput", decode: (v) => v as AgreementInput });
const stateCodec = jsonCodec<AgreementState>({ typeName: "AgreementState", decode: (v) => v as AgreementState });
const exportRefCodec = jsonCodec<ExportRef>({ typeName: "ExportRef", decode: (v) => v as ExportRef });
const bookedRefCodec = jsonCodec<BookedRef>({ typeName: "BookedRef", decode: (v) => v as BookedRef });
const controlCodec = jsonCodec<{ action: ControlAction }>({ typeName: "Control", decode: (v) => v as { action: ControlAction } });
const decisionCodec = jsonCodec<{ action: "retry" | "skip" }>({ typeName: "Decision", decode: (v) => v as { action: "retry" | "skip" } });
const decisionResultCodec = jsonCodec<DecisionResult>({ typeName: "DecisionResult", decode: (v) => v as DecisionResult });
const exportNumberCodec = jsonCodec<{ exportNumber: number }>({ typeName: "ExportNumber", decode: (v) => v as { exportNumber: number } });

// All mutable agreement progress lives in one Attribute, changed only under its lock by short Steps and RPCs
// that make no external calls.
export const agreementState = new Attribute("agreement-state", stateCodec);
const control = new Channel("export-control", controlCodec);
const decisions = new ChannelMap("failed-export-decisions", decisionCodec);

export interface ExportServices {
  takings(agreementId: string, exportNumber: number, signal: AbortSignal): Promise<number>;
  book(args: { reference: string; agreementId: string; exportNumber: number; amountCents: number }, signal: AbortSignal): Promise<string>;
}

function resolved(s: AgreementState): number { return s.booked + s.skipped; }
function finishIfDone(s: AgreementState): { state: AgreementState; decision?: StepDecision } {
  if (resolved(s) >= s.totalExports && s.failed.length === 0) {
    const state = { ...s, finished: true };
    return { state, decision: gracefulComplete({ booked: s.booked, skipped: s.skipped }) };
  }
  return { state: s };
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Creates the agreement state; the first export is due 6 hours after the start."
class StartAgreement implements Step<AgreementInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartAgreement"; }
  public execute(context: Context, input: AgreementInput): StepDecision {
    agreementState.set(context, {
      agreementId: input.agreementId, totalExports: input.totalExports, nextExport: 1,
      nextDueMs: context.flowStartedAt.getTime() + EXPORT_INTERVAL_MS,
      booked: 0, skipped: 0, failed: [], finished: false,
    });
    return goTo(NextExportTick, {});
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Waits for the 6-hour deadline or an operator action, then starts or skips the next export."
class NextExportTick implements Step<object> {
  public readonly inputCodec = jsonCodec<object>({ typeName: "Empty", decode: (v) => (v ?? {}) as object });
  public getStepType(): string { return "NextExportTick"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [agreementState.lock()] };
  }
  public async waitFor(context: Context): Promise<Wait> {
    const [s] = await Promise.resolve([agreementState.get(context)]);
    const remaining = Math.max(1000, Math.ceil(((s?.nextDueMs ?? Date.now()) - Date.now()) / 1000) * 1000);
    return Wait.anyOf(control.forOne(), Timer.byDuration(remaining, "next-export"));
  }
  public execute(context: Context): StepDecision {
    const s = agreementState.get(context)!;
    const n = s.nextExport;
    const msg = control.results(context)[0];
    const operator = msg !== undefined;
    // Timer: keep the original rhythm. Operator action: the rhythm restarts from now.
    const nextDueMs = operator ? Date.now() + EXPORT_INTERVAL_MS : s.nextDueMs + EXPORT_INTERVAL_MS;
    const skip = operator && msg.action === "skip";
    let next: AgreementState = { ...s, nextExport: n + 1, nextDueMs, skipped: s.skipped + (skip ? 1 : 0) };
    const more = n < s.totalExports;
    if (skip) {
      const done = finishIfDone(next);
      agreementState.set(context, done.state);
      if (done.decision) return done.decision;
      return more ? goTo(NextExportTick, {}) : deadEnd();
    }
    agreementState.set(context, next);
    const run = StepMovement.of(RunExport, { exportNumber: n });
    return more ? goToMany(run, StepMovement.of(NextExportTick, {})) : goToMany(run);
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sums the takings of one export and books them in the ledger under a stable reference."
class RunExport implements Step<ExportRef> {
  public readonly inputCodec = exportRefCodec;
  public constructor(private readonly services: ExportServices) {}
  public getStepType(): string { return "RunExport"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * HOUR,
      heartbeatTimeoutMs: 5 * HOUR,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 30_000, totalDurationMs: 24 * HOUR },
      executeFailure: ExecuteFailure.proceedTo(RecordFailedExport),
    };
  }
  public async execute(context: AsyncContext, ref: ExportRef): Promise<StepDecision> {
    const agreementId = context.flowId;
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(2 * HOUR + 10 * 60_000)]);
    const amountCents = await this.services.takings(agreementId, ref.exportNumber, signal);
    // The reference is fixed per agreement and export, so every retry (or a later operator retry) is one booking.
    const bookingId = await this.services.book(
      { reference: `${agreementId}:export:${ref.exportNumber}`, agreementId, exportNumber: ref.exportNumber, amountCents },
      signal,
    );
    return goTo(RecordBooked, { exportNumber: ref.exportNumber, bookingId });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Counts a booked export and completes the agreement when everything is settled."
class RecordBooked implements Step<BookedRef> {
  public readonly inputCodec = bookedRefCodec;
  public getStepType(): string { return "RecordBooked"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [agreementState.lock()] }; }
  public execute(context: Context, _ref: BookedRef): StepDecision {
    const s = agreementState.get(context)!;
    const done = finishIfDone({ ...s, booked: s.booked + 1 });
    agreementState.set(context, done.state);
    return done.decision ?? deadEnd();
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Records the failed export and the ledger's reason so the on-call operator can see it."
class RecordFailedExport implements Step<ExportRef> {
  public readonly inputCodec = exportRefCodec;
  public getStepType(): string { return "RecordFailedExport"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [agreementState.lock()] }; }
  public execute(context: Context, ref: ExportRef): StepDecision {
    const s = agreementState.get(context)!;
    const entry: FailedExport = {
      exportNumber: ref.exportNumber,
      reason: context.recoveryError?.detail ?? "unknown failure",
      failedAt: new Date().toISOString(),
    };
    agreementState.set(context, { ...s, failed: [...s.failed.filter((f) => f.exportNumber !== ref.exportNumber), entry] });
    return goTo(AwaitOperatorDecision, ref);
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Waits for the operator to retry or skip this one failed export."
class AwaitOperatorDecision implements Step<ExportRef> {
  public readonly inputCodec = exportRefCodec;
  public getStepType(): string { return "AwaitOperatorDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [agreementState.lock()] }; }
  public waitFor(_context: Context, ref: ExportRef): Wait {
    return Wait.until(decisions.forOne(String(ref.exportNumber)));
  }
  public execute(context: Context, ref: ExportRef): StepDecision {
    const s = agreementState.get(context)!;
    const decision = decisions.results(context, String(ref.exportNumber))[0];
    const failed = s.failed.filter((f) => f.exportNumber !== ref.exportNumber);
    if (decision?.action === "retry") {
      agreementState.set(context, { ...s, failed });
      return goTo(RunExport, ref);
    }
    const done = finishIfDone({ ...s, failed, skipped: s.skipped + 1 });
    agreementState.set(context, done.state);
    return done.decision ?? deadEnd();
  }
}

export class ParkingSyncFlow implements Flow<AgreementInput> {
  private readonly start = new StartAgreement();
  private readonly tick = new NextExportTick();
  private readonly runExport: RunExport;
  private readonly booked = new RecordBooked();
  private readonly recordFailed = new RecordFailedExport();
  private readonly await = new AwaitOperatorDecision();

  public constructor(services: ExportServices) { this.runExport = new RunExport(services); }
  public getFlowType(): string { return "ParkingSyncFlow"; }
  public getSteps(): StepList<AgreementInput> {
    return StepList.startStep(this.start).otherSteps(this.tick, this.runExport, this.booked, this.recordFailed, this.await);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [agreementState], channels: [control, decisions] };
  }

  /** Operator: run the next export right now, or skip it. The 6-hour rhythm restarts from this moment. */
  @rpc({ inputCodec: jsonCodec<{ action: ControlAction }>({ typeName: "Control", decode: (v) => v as { action: ControlAction } }),
         outputCodec: decisionResultCodec, lockAttributes: [agreementState.lock()] })
  public controlNextExport(context: Context, input: { action: ControlAction }): RPCResult<DecisionResult> {
    const s = agreementState.get(context);
    if (!s || s.nextExport > s.totalExports) return { output: { accepted: false, message: "all exports have already been started" } };
    control.publish(context, { action: input.action });
    return { output: { accepted: true, message: `${input.action} requested for export ${s.nextExport}` } };
  }

  /** Operator: retry or skip one failed export. Each failed export is decided separately. */
  @rpc({ inputCodec: jsonCodec<{ exportNumber: number; action: "retry" | "skip" }>({ typeName: "FailedExportDecision", decode: (v) => v as { exportNumber: number; action: "retry" | "skip" } }),
         outputCodec: decisionResultCodec, lockAttributes: [agreementState.lock()] })
  public decideFailedExport(context: Context, input: { exportNumber: number; action: "retry" | "skip" }): RPCResult<DecisionResult> {
    const s = agreementState.get(context);
    const entry = s?.failed.find((f) => f.exportNumber === input.exportNumber);
    if (!s || !entry) return { output: { accepted: false, message: `export ${input.exportNumber} is not waiting for a decision` } };
    if (entry.decided) return { output: { accepted: false, message: `export ${input.exportNumber} was already decided: ${entry.decided}` } };
    if (input.action !== "retry" && input.action !== "skip") return { output: { accepted: false, message: "action must be retry or skip" } };
    agreementState.set(context, { ...s, failed: s.failed.map((f) => (f.exportNumber === input.exportNumber ? { ...f, decided: input.action } : f)) });
    decisions.publish(context, String(input.exportNumber), { action: input.action });
    return { output: { accepted: true, message: `${input.action} accepted for export ${input.exportNumber}` } };
  }
}

void stringCodec; void StepRef; void exportNumberCodec;

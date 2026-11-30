import {
  Attribute,
  AttributeMap,
  Channel,
  ChannelMap,
  ExecuteFailure,
  StepList,
  StepMovement,
  Timer,
  Wait,
  deadEnd,
  doubleCodec,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { MeterTakings, TreasuryLedger } from "./services.js";

// ---------------------------------------------------------------------------
// Business constants
// ---------------------------------------------------------------------------
const EXPORT_INTERVAL_MS = 6 * 60 * 60_000;
const EXPORT_MAX_DURATION_MS = 2 * 60 * 60_000;
const EXPORT_MAX_ATTEMPTS = 3;
// Three attempts of up to 2 hours each, plus backoff.
const EXPORT_RETRY_BUDGET_MS = 8 * 60 * 60_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface AgreementInput {
  /** Fixed number of exports covered by this agreement, for example 360. */
  readonly totalExports: number;
}

export interface Progress {
  readonly total: number;
  readonly booked: number;
  readonly skipped: number;
}

export type OperatorDecision = "retry" | "skip";

export interface FailedExport {
  readonly exportNumber: number;
  /** Counts the failures of this export. Keys the decision Channel, so a decision never reaches a later failure. */
  readonly round: number;
  /** Amount that was to be booked, when the takings were already summed. */
  readonly amountCents?: number;
  readonly reason: string;
  readonly errorType: string;
  /** Set once the operator decided; the waiting Step consumes the matching decision message. */
  readonly decision?: OperatorDecision;
}

export interface AgreementStatus {
  readonly totalExports: number;
  /** Export slots reached so far (started, run now, or skipped). */
  readonly scheduledExports: number;
  /** Exports booked or skipped. */
  readonly doneExports: number;
  readonly bookedExports: number;
  readonly skippedExports: number;
  /** Failed exports that wait for an operator decision. */
  readonly failedExportsAwaitingDecision: readonly FailedExport[];
}

export interface RequestResult {
  readonly accepted: boolean;
  readonly message: string;
}

export interface DecideInput {
  readonly exportNumber: number;
  readonly decision: OperatorDecision;
}

interface SlotInput {
  readonly exportNumber: number;
}

/** Carries one export through collect, book, failure, and operator decision. */
interface ExportInput {
  readonly exportNumber: number;
  /** Failures so far of this export. */
  readonly failureRounds: number;
  /** Set once the takings are summed; the sum never changes on a retry. */
  readonly amountCents?: number;
}

interface ResolveInput {
  readonly exportNumber: number;
  readonly outcome: "booked" | "skipped";
}

// ---------------------------------------------------------------------------
// Durable state
// ---------------------------------------------------------------------------
const progress = new Attribute("progress", jsonCodec<Progress>());
const scheduledExports = new Attribute("scheduled-exports", doubleCodec);
/** Meter position up to which takings are already summed into some export. */
const meterCursor = new Attribute("meter-cursor", stringCodec);
/** Failed exports that wait for a decision, keyed by export number. Bounded by the agreement size. */
const failedExports = new AttributeMap("failed-exports", jsonCodec<FailedExport>());

const exportNow = new Channel("export-now", stringCodec);
const skipNextExport = new Channel("skip-next-export", stringCodec);
/** One instance per failed export and round. */
const decisions = new ChannelMap("failed-export-decisions", stringCodec);

const key = (exportNumber: number): string => String(exportNumber);
const decisionKey = (exportNumber: number, round: number): string => `${exportNumber}-${round}`;
const exportReference = (flowId: string, exportNumber: number): string => `${flowId}:export:${exportNumber}`;

const exportStepOptions = (): StepOptions => ({
  executeMethodTimeoutMs: EXPORT_MAX_DURATION_MS,
  heartbeatTimeoutMs: EXPORT_MAX_DURATION_MS,
  executeRetry: { maximumAttempts: EXPORT_MAX_ATTEMPTS, totalDurationMs: EXPORT_RETRY_BUDGET_MS },
  executeDurability: "sync",
});

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Record the agreement size and start the 6-hour export rhythm."
class StartAgreement implements Step<AgreementInput> {
  public readonly inputCodec = jsonCodec<AgreementInput>();

  public getStepType(): string {
    return "StartAgreement";
  }

  public execute(context: Context, input: AgreementInput): StepDecision {
    if (!Number.isInteger(input.totalExports) || input.totalExports < 1) {
      return forceFail(`totalExports must be a positive integer, got ${String(input.totalExports)}`);
    }
    progress.set(context, { total: input.totalExports, booked: 0, skipped: 0 });
    scheduledExports.set(context, 0);
    meterCursor.set(context, "0");
    return goTo(AwaitExportSlot, { exportNumber: 1 });
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours or an operator request, then run or skip this export and arm the next wait."
class AwaitExportSlot implements Step<SlotInput> {
  public readonly inputCodec = jsonCodec<SlotInput>();

  public getStepType(): string {
    return "AwaitExportSlot";
  }

  public waitFor(_context: Context, _input: SlotInput): Wait {
    // Each slot is a fresh wait, so an operator request restarts the 6-hour rhythm.
    return Wait.anyOf(
      Timer.byDuration(EXPORT_INTERVAL_MS, "export-interval"),
      exportNow.forOne(),
      skipNextExport.forOne(),
    );
  }

  public execute(context: Context, input: SlotInput): StepDecision {
    const exportNumber = input.exportNumber;
    const total = progress.get(context)?.total ?? 0;
    scheduledExports.set(context, exportNumber);
    const isLast = exportNumber >= total;

    if (skipNextExport.results(context).length > 0) {
      if (isLast) {
        return goTo(MarkExportResolved, { exportNumber, outcome: "skipped" });
      }
      return goToMany(
        StepMovement.of(MarkExportResolved, { exportNumber, outcome: "skipped" }),
        StepMovement.of(AwaitExportSlot, { exportNumber: exportNumber + 1 }),
      );
    }

    if (isLast) {
      return goTo(CollectTakings, { exportNumber, failureRounds: 0 });
    }
    // The next wait starts together with the export, so a slow export never shifts the rhythm.
    return goToMany(
      StepMovement.of(CollectTakings, { exportNumber, failureRounds: 0 }),
      StepMovement.of(AwaitExportSlot, { exportNumber: exportNumber + 1 }),
    );
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the takings since the previous export, once, and carry the sum to the booking."
class CollectTakings implements Step<ExportInput> {
  public readonly inputCodec = jsonCodec<ExportInput>();

  public constructor(private readonly meters: MeterTakings) {}

  public getStepType(): string {
    return "CollectTakings";
  }

  public getStepOptions(): StepOptions {
    return {
      ...exportStepOptions(),
      // The cursor is a read-modify-write shared by parallel exports.
      executeLockAttributes: [meterCursor.lock()],
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  public async execute(context: AsyncContext, input: ExportInput): Promise<StepDecision> {
    const since = meterCursor.get(context) ?? "0";
    const takings = await this.meters.collectTakings(since);
    meterCursor.set(context, takings.upToCursor);
    return goTo(BookExport, { ...input, amountCents: takings.amountCents });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Book the summed takings in the treasury ledger under the export's fixed reference."
class BookExport implements Step<ExportInput> {
  public readonly inputCodec = jsonCodec<ExportInput>();

  public constructor(private readonly ledger: TreasuryLedger) {}

  public getStepType(): string {
    return "BookExport";
  }

  public getStepOptions(): StepOptions {
    return {
      ...exportStepOptions(),
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  public async execute(context: AsyncContext, input: ExportInput): Promise<StepDecision> {
    if (input.amountCents === undefined) {
      return forceFail(`export ${input.exportNumber} reached booking without a summed amount`);
    }
    // The reference is fixed per export: a retry or replay is booked once.
    await this.ledger.bookExport({
      reference: exportReference(context.flowId, input.exportNumber),
      amountCents: input.amountCents,
    });
    return goTo(MarkExportResolved, { exportNumber: input.exportNumber, outcome: "booked" });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count a booked or skipped export as done and end the agreement after the last one."
class MarkExportResolved implements Step<ResolveInput> {
  public readonly inputCodec = jsonCodec<ResolveInput>();

  public getStepType(): string {
    return "MarkExportResolved";
  }

  public getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      // Short lock: the counters are shared by every parallel export.
      executeLockAttributes: [progress.lock()],
    };
  }

  public execute(context: Context, input: ResolveInput): StepDecision {
    const current = progress.get(context);
    if (current === undefined) {
      return forceFail("agreement progress is missing");
    }
    failedExports.delete(context, key(input.exportNumber));
    const next: Progress = {
      total: current.total,
      booked: current.booked + (input.outcome === "booked" ? 1 : 0),
      skipped: current.skipped + (input.outcome === "skipped" ? 1 : 0),
    };
    progress.set(context, next);
    if (next.booked + next.skipped >= next.total) {
      return gracefulComplete({ booked: next.booked, skipped: next.skipped });
    }
    return deadEnd();
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record which export failed and why after three tries, then wait for the operator."
class RecordExportFailure implements Step<ExportInput> {
  public readonly inputCodec = jsonCodec<ExportInput>();

  public getStepType(): string {
    return "RecordExportFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeDurability: "sync" };
  }

  public execute(context: Context, input: ExportInput): StepDecision {
    const round = input.failureRounds + 1;
    failedExports.set(context, key(input.exportNumber), {
      exportNumber: input.exportNumber,
      round,
      amountCents: input.amountCents,
      reason: context.recoveryError?.detail ?? "unknown",
      errorType: context.recoveryError?.errorType ?? "unknown",
    });
    return goTo(AwaitOperatorDecision, { ...input, failureRounds: round });
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this failed export, independent of every other export."
class AwaitOperatorDecision implements Step<ExportInput> {
  public readonly inputCodec = jsonCodec<ExportInput>();

  public getStepType(): string {
    return "AwaitOperatorDecision";
  }

  public waitFor(_context: Context, input: ExportInput): Wait {
    return Wait.until(decisions.forOne(decisionKey(input.exportNumber, input.failureRounds)));
  }

  public execute(context: Context, input: ExportInput): StepDecision {
    const [decision] = decisions.results(context, decisionKey(input.exportNumber, input.failureRounds));
    if (decision === "skip") {
      return goTo(MarkExportResolved, { exportNumber: input.exportNumber, outcome: "skipped" });
    }
    failedExports.delete(context, key(input.exportNumber));
    if (input.amountCents === undefined) {
      // The takings were never summed: retry from the start.
      return goTo(CollectTakings, input);
    }
    // The takings are summed: book the same amount under the same reference.
    return goTo(BookExport, input);
  }
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------
export class ParkingExportFlow implements Flow<AgreementInput> {
  private readonly startAgreement = new StartAgreement();
  private readonly awaitExportSlot = new AwaitExportSlot();
  private readonly collectTakings: CollectTakings;
  private readonly bookExport: BookExport;
  private readonly markExportResolved = new MarkExportResolved();
  private readonly recordExportFailure = new RecordExportFailure();
  private readonly awaitOperatorDecision = new AwaitOperatorDecision();

  public constructor(meters: MeterTakings, ledger: TreasuryLedger) {
    this.collectTakings = new CollectTakings(meters);
    this.bookExport = new BookExport(ledger);
  }

  public getFlowType(): string {
    return "ParkingExportFlow";
  }

  public getSteps(): StepList<AgreementInput> {
    return StepList.startStep(this.startAgreement).otherSteps(
      this.awaitExportSlot,
      this.collectTakings,
      this.bookExport,
      this.markExportResolved,
      this.recordExportFailure,
      this.awaitOperatorDecision,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [progress, scheduledExports, meterCursor, failedExports],
      channels: [exportNow, skipNextExport, decisions],
    };
  }

  /** Operator: run the next export right now. It counts as that export and restarts the 6-hour rhythm. */
  @rpc({ outputCodec: jsonCodec<RequestResult>() })
  public requestExportNow(context: Context): RPCResult<RequestResult> {
    return { output: this.publishOperatorRequest(context, exportNow, "export now") };
  }

  /** Operator: skip the next export. It counts as that export and restarts the 6-hour rhythm. */
  @rpc({ outputCodec: jsonCodec<RequestResult>() })
  public requestSkipNextExport(context: Context): RPCResult<RequestResult> {
    return { output: this.publishOperatorRequest(context, skipNextExport, "skip next export") };
  }

  /**
   * Operator: retry or skip one failed export. Invoke it with that export's
   * failure record locked and loaded (the controller does).
   */
  @rpc({ inputCodec: jsonCodec<DecideInput>(), outputCodec: jsonCodec<RequestResult>() })
  public decideFailedExport(context: Context, input: DecideInput): RPCResult<RequestResult> {
    if (input.decision !== "retry" && input.decision !== "skip") {
      return { output: { accepted: false, message: "decision must be retry or skip" } };
    }
    const failed = failedExports.get(context, key(input.exportNumber));
    if (failed === undefined) {
      return { output: { accepted: false, message: `export ${input.exportNumber} has no failure waiting for a decision` } };
    }
    if (failed.decision !== undefined) {
      return { output: { accepted: false, message: `export ${input.exportNumber} was already decided: ${failed.decision}` } };
    }
    failedExports.set(context, key(input.exportNumber), { ...failed, decision: input.decision });
    decisions.publish(context, decisionKey(failed.exportNumber, failed.round), input.decision);
    return { output: { accepted: true, message: `export ${input.exportNumber}: ${input.decision}` } };
  }

  @rpc({ outputCodec: jsonCodec<AgreementStatus>(), loadAttributeMaps: [failedExports] })
  public getAgreementStatus(context: Context): RPCResult<AgreementStatus> {
    const current = progress.get(context);
    const waiting: FailedExport[] = [];
    for (const instance of failedExports.getAllInstanceKeys(context)) {
      const failed = failedExports.get(context, instance);
      if (failed !== undefined && failed.decision === undefined) {
        waiting.push(failed);
      }
    }
    waiting.sort((a, b) => a.exportNumber - b.exportNumber);
    return {
      output: {
        totalExports: current?.total ?? 0,
        scheduledExports: scheduledExports.get(context),
        doneExports: (current?.booked ?? 0) + (current?.skipped ?? 0),
        bookedExports: current?.booked ?? 0,
        skippedExports: current?.skipped ?? 0,
        failedExportsAwaitingDecision: waiting,
      },
    };
  }

  private publishOperatorRequest(context: Context, channel: Channel<string>, label: string): RequestResult {
    const current = progress.get(context);
    if (current === undefined) {
      return { accepted: false, message: `${label}: the agreement is still starting, try again` };
    }
    if (scheduledExports.get(context) >= current.total) {
      return { accepted: false, message: `${label}: every export of the agreement is already scheduled` };
    }
    if (exportNow.size(context) + skipNextExport.size(context) > 0) {
      return { accepted: false, message: `${label}: an operator request for the next export is already pending` };
    }
    channel.publish(context, label);
    return { accepted: true, message: `${label}: accepted` };
  }
}

export { failedExports, progress, scheduledExports };

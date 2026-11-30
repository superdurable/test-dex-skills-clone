/** ParkingRevenueSyncFlow: export parking takings to the treasury ledger every 6 hours. */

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
  booleanCodec,
  deadEnd,
  doubleCodec,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCInvokeOptions,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeParkingMeterService, FakeTreasuryLedger } from "./parking-services.js";

export interface SyncAgreement {
  readonly agreementId: string;
  readonly exportCount: number;
}

/** One export occurrence; also the input of every Step after the start. */
export interface ExportSlot {
  readonly agreementId: string;
  readonly exportNumber: number;
  readonly exportCount: number;
}

export interface FailedExport {
  readonly exportNumber: number;
  readonly reason: string;
}

export interface SyncStatus {
  readonly exportsDone: number;
  readonly failedExportsAwaitingDecision: readonly FailedExport[];
}

const EXPORT_INTERVAL_MS = 6 * 3_600_000;
const EXPORT_ATTEMPT_LIMIT_MS = 2.5 * 3_600_000;
/** Covers three full attempts plus backoff, so a slow rejection still gets its third try. */
const EXPORT_RETRY_BUDGET_MS = 8 * 3_600_000;

/** Exports booked or skipped so far. */
export const exportsDone = new Attribute("exports-done", doubleCodec);
/** Failed exports waiting for the operator, keyed by export number. */
export const failedExports = new AttributeMap("failed-exports", jsonCodec<FailedExport>({ typeName: "FailedExport" }));

export const exportNowRequests = new Channel("export-now", voidCodec);
export const skipNextExportRequests = new Channel("skip-next-export", voidCodec);
/** Operator decisions for one failed export, keyed by export number. */
export const retryExportDecisions = new ChannelMap("retry-failed-export", voidCodec);
export const skipExportDecisions = new ChannelMap("skip-failed-export", voidCodec);

const exportSlotCodec = jsonCodec<ExportSlot>({ typeName: "ExportSlot" });

function exportKey(exportNumber: number): string {
  return String(exportNumber);
}

function isLastExport(slot: ExportSlot): boolean {
  return slot.exportNumber === slot.exportCount;
}

function nextSlot(slot: ExportSlot): ExportSlot {
  return { ...slot, exportNumber: slot.exportNumber + 1 };
}

function addExportDone(context: Context): void {
  exportsDone.set(context, exportsDone.get(context) + 1);
}

/** Call-time lock and load of one failed export, so only one decision is accepted per failure. */
export function failedExportDecisionOptions(exportNumber: number): RPCInvokeOptions {
  const key = exportKey(exportNumber);
  return { lockAttributeMapInstances: [failedExports.lock(key)], loadAttributeMapInstances: [failedExports.load(key)] };
}

/** Removes the export from the waiting set; returns false when it was not waiting. */
function claimFailedExport(context: Context, exportNumber: number): boolean {
  const key = exportKey(exportNumber);
  if (failedExports.get(context, key) === undefined) {
    return false;
  }
  failedExports.delete(context, key);
  return true;
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Validate the export count and start waiting for the first export."
class StartAgreement implements Step<SyncAgreement> {
  public readonly inputCodec = jsonCodec<SyncAgreement>({ typeName: "SyncAgreement" });

  public getStepType(): string {
    return "StartAgreement";
  }

  public execute(_context: Context, agreement: SyncAgreement): StepDecision {
    if (!Number.isInteger(agreement.exportCount) || agreement.exportCount <= 0) {
      return forceFail("the export count must be a positive whole number");
    }
    return goTo(WaitForNextExport, {
      agreementId: agreement.agreementId,
      exportNumber: 1,
      exportCount: agreement.exportCount,
    });
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours or for an operator's run-now or skip, then start the export and the next wait together."
class WaitForNextExport implements Step<ExportSlot> {
  public readonly inputCodec = exportSlotCodec;

  public getStepType(): string {
    return "WaitForNextExport";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [exportsDone.lock()] };
  }

  public waitFor(_context: Context, _slot: ExportSlot): Wait {
    return Wait.anyOf(
      Timer.byDuration(EXPORT_INTERVAL_MS),
      exportNowRequests.forOne(),
      skipNextExportRequests.forOne(),
    );
  }

  public execute(context: Context, slot: ExportSlot): StepDecision {
    if (skipNextExportRequests.results(context).length > 0) {
      addExportDone(context);
      if (isLastExport(slot)) {
        return gracefulComplete();
      }
      return goTo(WaitForNextExport, nextSlot(slot));
    }
    if (isLastExport(slot)) {
      return goTo(BookExport, slot);
    }
    return goToMany(StepMovement.of(BookExport, slot), StepMovement.of(WaitForNextExport, nextSlot(slot)));
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger once."
class BookExport implements Step<ExportSlot> {
  public readonly inputCodec = exportSlotCodec;

  public constructor(
    private readonly meters: FakeParkingMeterService,
    private readonly ledger: FakeTreasuryLedger,
  ) {}

  public getStepType(): string {
    return "BookExport";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: EXPORT_ATTEMPT_LIMIT_MS,
      heartbeatTimeoutMs: EXPORT_ATTEMPT_LIMIT_MS,
      executeRetry: {
        initialIntervalMs: 30_000,
        backoffCoefficient: 2,
        maximumAttempts: 3,
        totalDurationMs: EXPORT_RETRY_BUDGET_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordExportFailure),
    };
  }

  public execute(context: Context, slot: ExportSlot): StepDecision {
    const amountCents = this.meters.sumTakingsSincePreviousExport(slot.agreementId, slot.exportNumber);
    // Stable across retries, operator retries, and Worker restarts.
    const reference = `${context.flowId}-export-${slot.exportNumber}`;
    this.ledger.bookTakings(reference, slot.exportNumber, amountCents);
    return goTo(RecordExportBooked, slot);
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count the booked export and complete the agreement after the last one."
class RecordExportBooked implements Step<ExportSlot> {
  public readonly inputCodec = exportSlotCodec;

  public getStepType(): string {
    return "RecordExportBooked";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [exportsDone.lock()] };
  }

  public execute(context: Context, slot: ExportSlot): StepDecision {
    addExportDone(context);
    if (isLastExport(slot)) {
      return gracefulComplete();
    }
    return deadEnd();
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record which export the ledger rejected and why, for the on-call operator."
class RecordExportFailure implements Step<ExportSlot> {
  public readonly inputCodec = exportSlotCodec;

  public getStepType(): string {
    return "RecordExportFailure";
  }

  public execute(context: Context, slot: ExportSlot): StepDecision {
    const reason = context.recoveryError?.detail ?? "the treasury ledger rejected the export";
    failedExports.set(context, exportKey(slot.exportNumber), { exportNumber: slot.exportNumber, reason });
    return goTo(AwaitOperatorDecision, slot);
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this failed export."
class AwaitOperatorDecision implements Step<ExportSlot> {
  public readonly inputCodec = exportSlotCodec;

  public getStepType(): string {
    return "AwaitOperatorDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [exportsDone.lock()] };
  }

  public waitFor(_context: Context, slot: ExportSlot): Wait {
    const key = exportKey(slot.exportNumber);
    return Wait.anyOf(retryExportDecisions.forOne(key), skipExportDecisions.forOne(key));
  }

  public execute(context: Context, slot: ExportSlot): StepDecision {
    // The decision RPC already removed this export from the waiting set.
    if (retryExportDecisions.results(context, exportKey(slot.exportNumber)).length > 0) {
      return goTo(BookExport, slot);
    }
    addExportDone(context);
    if (isLastExport(slot)) {
      return gracefulComplete();
    }
    return deadEnd();
  }
}

export class ParkingRevenueSyncFlow implements Flow<SyncAgreement> {
  private readonly startAgreement = new StartAgreement();
  private readonly waitForNextExport = new WaitForNextExport();
  private readonly bookExport: BookExport;
  private readonly recordExportBooked = new RecordExportBooked();
  private readonly recordExportFailure = new RecordExportFailure();
  private readonly awaitOperatorDecision = new AwaitOperatorDecision();

  public constructor(meters: FakeParkingMeterService, ledger: FakeTreasuryLedger) {
    this.bookExport = new BookExport(meters, ledger);
  }

  public getFlowType(): string {
    return "ParkingRevenueSyncFlow";
  }

  public getSteps(): StepList<SyncAgreement> {
    return StepList.startStep(this.startAgreement).otherSteps(
      this.waitForNextExport,
      this.bookExport,
      this.recordExportBooked,
      this.recordExportFailure,
      this.awaitOperatorDecision,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [exportsDone, failedExports],
      channels: [exportNowRequests, skipNextExportRequests, retryExportDecisions, skipExportDecisions],
    };
  }

  /** Runs the next export now; the 6-hour rhythm restarts from it. */
  @rpc()
  public exportNow(context: Context): void {
    exportNowRequests.publish(context, undefined);
  }

  /** Skips the next export; it counts as that export and the rhythm restarts. */
  @rpc()
  public skipNextExport(context: Context): void {
    skipNextExportRequests.publish(context, undefined);
  }

  /**
   * Retries one failed export; returns false when that export does not wait for a decision.
   * Invoke it with {@link failedExportDecisionOptions}: the instance lock makes the claim atomic.
   */
  @rpc({ inputCodec: doubleCodec, outputCodec: booleanCodec })
  public retryFailedExport(context: Context, exportNumber: number): RPCResult<boolean> {
    if (!claimFailedExport(context, exportNumber)) {
      return { output: false };
    }
    retryExportDecisions.publish(context, exportKey(exportNumber), undefined);
    return { output: true };
  }

  /**
   * Skips one failed export; returns false when that export does not wait for a decision.
   * Invoke it with {@link failedExportDecisionOptions}: the instance lock makes the claim atomic.
   */
  @rpc({ inputCodec: doubleCodec, outputCodec: booleanCodec })
  public skipFailedExport(context: Context, exportNumber: number): RPCResult<boolean> {
    if (!claimFailedExport(context, exportNumber)) {
      return { output: false };
    }
    skipExportDecisions.publish(context, exportKey(exportNumber), undefined);
    return { output: true };
  }

  /** Reads how many exports are done and which failed exports wait for a decision. */
  @rpc({ outputCodec: jsonCodec<SyncStatus>({ typeName: "SyncStatus" }), loadAttributeMaps: [failedExports] })
  public getSyncStatus(context: Context): RPCResult<SyncStatus> {
    const waiting: FailedExport[] = [];
    for (const key of failedExports.getAllInstanceKeys(context)) {
      waiting.push(failedExports.get(context, key));
    }
    waiting.sort((left, right) => left.exportNumber - right.exportNumber);
    return { output: { exportsDone: exportsDone.get(context), failedExportsAwaitingDecision: waiting } };
  }
}

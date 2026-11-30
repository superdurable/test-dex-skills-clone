import {
  Attribute,
  ExecuteFailure,
  forceFail,
  goTo,
  gracefulComplete,
  jsonCodec,
  StepList,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { transferCodec, warehouseStages } from "./transfer.js";
import type { TransferProgress, WarehouseStage } from "./transfer.js";
import type { Warehouse } from "./warehouse.js";

export interface Transfer {
  sourceWarehouse: string;
  destinationWarehouse: string;
  product: string;
  quantity: number;
  note?: string;
}

export const transferRequest = new Attribute("transfer-request", transferCodec);
export const transferProgress = new Attribute("transfer-progress", jsonCodec<TransferProgress>());
export const initialProgress = { status: "in_progress", stage: "check_stock" } as const;

export interface RetryWindows {
  stageMs: number;
  rollbackMs: number;
  initialIntervalMs: number;
}

const hourMs = 60 * 60_000;
const defaultWindows: RetryWindows = { stageMs: hourMs, rollbackMs: 24 * hourMs, initialIntervalMs: 1_000 };
const flowIdPrefix = "warehouse-transfer-";

export function transferFlowId(transferId: string): string {
  return `${flowIdPrefix}${transferId}`;
}

function businessId(context: Context): string {
  return context.flowId.slice(flowIdPrefix.length);
}

function operationReference(context: Context, stage: WarehouseStage): string {
  return `${context.flowId}:${context.runId}:${stage}`;
}

function retryOptions(windows: RetryWindows, rollback = false): StepOptions {
  return {
    executeDurability: "sync",
    executeMethodTimeoutMs: rollback ? 45_000 : 12_000,
    executeRetry: {
      totalDurationMs: rollback ? windows.rollbackMs : windows.stageMs,
      initialIntervalMs: windows.initialIntervalMs,
      maximumIntervalMs: 30_000,
    },
  };
}

function checkRetryWindow(context: Context, windowMs: number): void {
  context.cancellationSignal.throwIfAborted();
  if (Date.now() >= context.firstAttemptAt.getTime() + windowMs) {
    throw new Error("Warehouse retry window elapsed");
  }
}

function pendingStage(context: Context, stage: WarehouseStage): void {
  transferProgress.set(context, { status: "in_progress", stage });
}

function rollbackStage(context: Context): WarehouseStage {
  const state = transferProgress.get(context);
  if (state?.status !== "in_progress" ||
      state.stage === "check_stock" || state.stage === "rollback") {
    throw new Error("Expected the last attempted warehouse stage");
  }
  return state.stage;
}

function rollbackReferences(context: Context, failedStage: WarehouseStage): string[] {
  return warehouseStages.slice(0, warehouseStages.indexOf(failedStage) + 1)
    .reverse()
    .map((stage) => operationReference(context, stage));
}

function rollbackProgress(context: Context): WarehouseStage {
  const state = transferProgress.get(context);
  if (state?.status !== "in_progress" || state.stage !== "rollback") {
    throw new Error("Expected a transfer in rollback");
  }
  return state.failedStage;
}

class WarehouseOperations {
  constructor(readonly warehouse: Warehouse, readonly windows: RetryWindows) {}

  async perform(context: Context, stage: WarehouseStage, transfer: Transfer): Promise<void> {
    checkRetryWindow(context, this.windows.stageMs);
    await this.warehouse.perform(
      stage, transfer, businessId(context), operationReference(context, stage), context.cancellationSignal,
    );
  }
}

// dex:group group-id:admission group-label:"Check stock"
// dex:explanation text:"Check the source warehouse before writing to either warehouse."
class CheckSourceStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "CheckSourceStock"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows),
      executeFailure: ExecuteFailure.proceedTo(RecordStockCheckFailure),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    transferRequest.set(context, transfer);
    checkRetryWindow(context, this.operations.windows.stageMs);
    const availableUnits = await this.operations.warehouse.readUnits(transfer, context.cancellationSignal);
    if (availableUnits < transfer.quantity) {
      transferProgress.set(context, { status: "refused", reason: "insufficient_stock", availableUnits });
      return gracefulComplete();
    }
    pendingStage(context, "dispatch_note");
    return goTo(WriteDispatchNote, transfer);
  }
}

// dex:group group-id:admission group-label:"Check stock"
// dex:explanation text:"Record a failed stock check without making warehouse changes."
class RecordStockCheckFailure implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "RecordStockCheckFailure"; }

  execute(context: Context, transfer: Transfer): StepDecision {
    transferRequest.set(context, transfer);
    transferProgress.set(context, { status: "failed", failedStage: "check_stock", rollback: "not_needed" });
    return forceFail("Source stock could not be checked");
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Write a dispatch note in the source warehouse ledger."
class WriteDispatchNote implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "WriteDispatchNote"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows),
      executeFailure: ExecuteFailure.proceedTo(BeginRollback),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.operations.perform(context, "dispatch_note", transfer);
    pendingStage(context, "remove_stock");
    return goTo(RemoveSourceStock, transfer);
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Remove the requested quantity from the source warehouse."
class RemoveSourceStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "RemoveSourceStock"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows),
      executeFailure: ExecuteFailure.proceedTo(BeginRollback),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.operations.perform(context, "remove_stock", transfer);
    pendingStage(context, "arrival_note");
    return goTo(WriteArrivalNote, transfer);
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Write an arrival note in the destination warehouse ledger."
class WriteArrivalNote implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "WriteArrivalNote"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows),
      executeFailure: ExecuteFailure.proceedTo(BeginRollback),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.operations.perform(context, "arrival_note", transfer);
    pendingStage(context, "add_stock");
    return goTo(AddDestinationStock, transfer);
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Add the requested quantity to the destination warehouse and complete the transfer."
class AddDestinationStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "AddDestinationStock"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows),
      executeFailure: ExecuteFailure.proceedTo(BeginRollback),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.operations.perform(context, "add_stock", transfer);
    transferProgress.set(context, { status: "completed" });
    return gracefulComplete();
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Record which stage failed before reversing the warehouse changes."
class BeginRollback implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "BeginRollback"; }

  execute(context: Context, transfer: Transfer): StepDecision {
    const failedStage = rollbackStage(context);
    transferProgress.set(context, { status: "in_progress", stage: "rollback", failedStage });
    return goTo(ReverseWarehouseChanges, transfer);
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Reverse the failed stage and each earlier warehouse change in reverse order."
class ReverseWarehouseChanges implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly operations: WarehouseOperations) {}
  getStepType(): string { return "ReverseWarehouseChanges"; }

  getStepOptions(): StepOptions {
    return {
      ...retryOptions(this.operations.windows, true),
      executeFailure: ExecuteFailure.proceedTo(RecordIncompleteRollback),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const failedStage = rollbackProgress(context);
    const failures: unknown[] = [];
    for (const reference of rollbackReferences(context, failedStage)) {
      checkRetryWindow(context, this.operations.windows.rollbackMs);
      try {
        await this.operations.warehouse.reverse(businessId(context), reference, context.cancellationSignal);
      } catch (error) {
        // An outage for one reference must not block attempts to reverse the others.
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "One or more warehouse reversals did not confirm");
    }
    transferProgress.set(context, { status: "failed", failedStage, rollback: "complete" });
    return forceFail("Warehouse stage failed and the transfer was reversed");
  }
}

// dex:group group-id:movement group-label:"Move stock"
// dex:explanation text:"Record an expired rollback and the original references that may require verification."
class RecordIncompleteRollback implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "RecordIncompleteRollback"; }

  execute(context: Context): StepDecision {
    const failedStage = rollbackProgress(context);
    transferProgress.set(context, {
      status: "failed",
      failedStage,
      rollback: "incomplete",
      referencesToVerify: rollbackReferences(context, failedStage),
    });
    return forceFail("Warehouse stage failed and rollback could not be confirmed");
  }
}

export class WarehouseTransferFlow implements Flow<Transfer> {
  private readonly checkSourceStock: CheckSourceStock;
  private readonly recordStockCheckFailure = new RecordStockCheckFailure();
  private readonly writeDispatchNote: WriteDispatchNote;
  private readonly removeSourceStock: RemoveSourceStock;
  private readonly writeArrivalNote: WriteArrivalNote;
  private readonly addDestinationStock: AddDestinationStock;
  private readonly beginRollback = new BeginRollback();
  private readonly reverseWarehouseChanges: ReverseWarehouseChanges;
  private readonly recordIncompleteRollback = new RecordIncompleteRollback();

  constructor(warehouse: Warehouse, windows: RetryWindows = defaultWindows) {
    const operations = new WarehouseOperations(warehouse, windows);
    this.checkSourceStock = new CheckSourceStock(operations);
    this.writeDispatchNote = new WriteDispatchNote(operations);
    this.removeSourceStock = new RemoveSourceStock(operations);
    this.writeArrivalNote = new WriteArrivalNote(operations);
    this.addDestinationStock = new AddDestinationStock(operations);
    this.reverseWarehouseChanges = new ReverseWarehouseChanges(operations);
  }

  getFlowType(): string { return "WarehouseTransferFlow"; }

  getSteps(): StepList<Transfer> {
    return StepList.startStep(this.checkSourceStock).otherSteps(
      this.recordStockCheckFailure,
      this.writeDispatchNote,
      this.removeSourceStock,
      this.writeArrivalNote,
      this.addDestinationStock,
      this.beginRollback,
      this.reverseWarehouseChanges,
      this.recordIncompleteRollback,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferRequest, transferProgress] };
  }
}

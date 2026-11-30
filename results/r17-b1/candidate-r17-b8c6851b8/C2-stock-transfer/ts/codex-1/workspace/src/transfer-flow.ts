import {
  Attribute,
  ExecuteFailure,
  StepList,
  forceFail,
  goTo,
  gracefulComplete,
  int64Codec,
  jsonCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { stages, transferCodec, type Stage, type Transfer } from "./transfer.js";
import { Warehouse } from "./warehouse.js";

export const stageBudgetMs = 60 * 60_000;
const reversalBudgetMs = 24 * 60 * 60_000;
const requestTimeoutMs = 10_000;

type Phase = "check_stock" | Stage;
type Progress =
  | { status: "in_progress"; stage: Phase }
  | { status: "in_progress"; stage: "reversing"; failedStage: Stage }
  | { status: "completed" }
  | { status: "refused"; reason: "insufficient_stock"; available: number }
  | { status: "failed"; stage: Phase; reversal: "unneeded" | "completed" | "incomplete" };

export const transferRequest = new Attribute("transfer-request", transferCodec);
export const transferProgress = new Attribute("transfer-progress", jsonCodec<Progress>({ typeName: "TransferProgress" }));
export const operationDeadline = new Attribute("operation-deadline", int64Codec);

function beginStage(context: Context, stage: Stage): void {
  transferProgress.set(context, { status: "in_progress", stage });
  operationDeadline.set(context, BigInt(Date.now() + stageBudgetMs));
}

function requestSignal(context: Context): AbortSignal {
  const remainingMs = Number(operationDeadline.get(context)) - Date.now();
  if (remainingMs <= 0) {
    throw new Error("Warehouse operation retry window expired");
  }
  return AbortSignal.any([
    context.cancellationSignal,
    AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs)),
  ]);
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Check that the source warehouse has enough units."
class CheckStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "CheckStock"; }
  getStepOptions(): StepOptions {
    return { ...stageOptions(), executeFailure: ExecuteFailure.proceedTo(RecordStockCheckFailure) };
  }
  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    const available = await this.warehouse.stock(transfer, requestSignal(context));
    if (available < transfer.quantity) {
      transferProgress.set(context, { status: "refused", reason: "insufficient_stock", available });
      return gracefulComplete();
    }
    beginStage(context, "dispatch");
    return goTo(WriteDispatch, transfer);
  }
}

function stageOptions(): StepOptions {
  return {
    executeMethodTimeoutMs: 15_000,
    executeRetry: { totalDurationMs: stageBudgetMs, maximumIntervalMs: 15_000 },
  };
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Write the dispatch note in the source ledger."
class WriteDispatch implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "WriteDispatch"; }
  getStepOptions(): StepOptions {
    return { ...stageOptions(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }
  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.warehouse.perform(context.flowId, transfer, "dispatch", requestSignal(context));
    beginStage(context, "remove");
    return goTo(RemoveStock, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Remove the units from source stock."
class RemoveStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "RemoveStock"; }
  getStepOptions(): StepOptions {
    return { ...stageOptions(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }
  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.warehouse.perform(context.flowId, transfer, "remove", requestSignal(context));
    beginStage(context, "arrival");
    return goTo(WriteArrival, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Write the arrival note in the destination ledger."
class WriteArrival implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "WriteArrival"; }
  getStepOptions(): StepOptions {
    return { ...stageOptions(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }
  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.warehouse.perform(context.flowId, transfer, "arrival", requestSignal(context));
    beginStage(context, "add");
    return goTo(AddStock, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Add the units to destination stock and complete the transfer."
class AddStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "AddStock"; }
  getStepOptions(): StepOptions {
    return { ...stageOptions(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }
  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.warehouse.perform(context.flowId, transfer, "add", requestSignal(context));
    transferProgress.set(context, { status: "completed" });
    return gracefulComplete();
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Record that the source stock check exhausted its retries."
class RecordStockCheckFailure implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "RecordStockCheckFailure"; }
  execute(context: Context): StepDecision {
    transferProgress.set(context, { status: "failed", stage: "check_stock", reversal: "unneeded" });
    return forceFail("Source stock check exhausted its retries");
  }
}

function reversalStage(context: Context): Stage {
  const progress = transferProgress.get(context);
  if (progress?.status === "in_progress" && progress.stage === "reversing") {
    return progress.failedStage;
  }
  throw new Error("Reversal state is missing");
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Record the failed stage and open the reversal retry window."
class BeginReversal implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "BeginReversal"; }
  execute(context: Context, transfer: Transfer): StepDecision {
    const progress = transferProgress.get(context);
    if (progress?.status !== "in_progress" || progress.stage === "check_stock" || progress.stage === "reversing") {
      throw new Error("Transfer stage is missing");
    }
    transferProgress.set(context, { status: "in_progress", stage: "reversing", failedStage: progress.stage });
    operationDeadline.set(context, BigInt(Date.now() + reversalBudgetMs));
    return goTo(ReverseTransfer, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Reverse every attempted stage, starting with the write that may have timed out after applying."
class ReverseTransfer implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  constructor(private readonly warehouse: Warehouse) {}
  getStepType(): string { return "ReverseTransfer"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 50_000,
      executeRetry: { totalDurationMs: reversalBudgetMs, maximumIntervalMs: 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordIncompleteReversal),
    };
  }
  async execute(context: AsyncContext): Promise<StepDecision> {
    const stage = reversalStage(context);
    const attempted = stages.slice(0, stages.indexOf(stage) + 1).reverse();
    const confirmed = new Set(context.getLastHeartbeatValue<Stage[]>());
    const errors: string[] = [];
    for (const operation of attempted) {
      if (confirmed.has(operation)) continue;
      context.cancellationSignal.throwIfAborted();
      try {
        await this.warehouse.reverse(context.flowId, operation, requestSignal(context));
      } catch (error) {
        errors.push(`${operation}: ${String(error)}`);
        continue;
      }
      confirmed.add(operation);
      await context.recordHeartbeat([...confirmed]);
    }
    if (errors.length > 0) {
      throw new Error(`Warehouse reversal needs retry: ${errors.join(", ")}`);
    }
    transferProgress.set(context, { status: "failed", stage, reversal: "completed" });
    return forceFail(`Transfer failed at ${stage}; warehouse changes reversed`);
  }
}

// dex:group group-id:transfer group-label:"Transfer stock"
// dex:explanation text:"Record that reversal exhausted its retries and needs investigation."
class RecordIncompleteReversal implements Step<Transfer> {
  readonly inputCodec = transferCodec;
  getStepType(): string { return "RecordIncompleteReversal"; }
  execute(context: Context): StepDecision {
    const stage = reversalStage(context);
    transferProgress.set(context, { status: "failed", stage, reversal: "incomplete" });
    return forceFail(`Transfer failed at ${stage}; reversal could not be confirmed`);
  }
}

export class WarehouseTransferFlow implements Flow<Transfer> {
  private readonly checkStock: CheckStock;
  private readonly writeDispatch: WriteDispatch;
  private readonly removeStock: RemoveStock;
  private readonly writeArrival: WriteArrival;
  private readonly addStock: AddStock;
  private readonly recordStockCheckFailure = new RecordStockCheckFailure();
  private readonly beginReversal = new BeginReversal();
  private readonly reverseTransfer: ReverseTransfer;
  private readonly recordIncompleteReversal = new RecordIncompleteReversal();

  constructor(warehouse: Warehouse) {
    this.checkStock = new CheckStock(warehouse);
    this.writeDispatch = new WriteDispatch(warehouse);
    this.removeStock = new RemoveStock(warehouse);
    this.writeArrival = new WriteArrival(warehouse);
    this.addStock = new AddStock(warehouse);
    this.reverseTransfer = new ReverseTransfer(warehouse);
  }

  getFlowType(): string { return "WarehouseTransfer"; }

  getSteps(): StepList<Transfer> {
    return StepList.startStep(this.checkStock).otherSteps(
      this.writeDispatch,
      this.removeStock,
      this.writeArrival,
      this.addStock,
      this.recordStockCheckFailure,
      this.beginReversal,
      this.reverseTransfer,
      this.recordIncompleteReversal,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferRequest, transferProgress, operationDeadline] };
  }
}

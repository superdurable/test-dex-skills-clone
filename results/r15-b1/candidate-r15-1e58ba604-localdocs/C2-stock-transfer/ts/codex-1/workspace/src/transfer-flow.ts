import {
  Attribute, ExecuteFailure, StepList, Timer, Wait, forceFail, goTo, gracefulComplete, jsonCodec,
} from "@superdurable/dex";
import type { AsyncContext, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { mutationStages, transferCodec } from "./transfer.js";
import type { MutationStage, Transfer, TransferState } from "./transfer.js";
import type { Warehouse } from "./warehouse.js";

const HOUR_MS = 60 * 60_000;
const STAGE_TIMEOUT_MS = 12_000;
const REVERSAL_TIMEOUT_MS = 40_000;
const REVERSAL_SETTLE_MS = 10_000;

export interface TransferRetries {
  stage: RetryPolicy;
  reversal: RetryPolicy;
}

export const defaultRetries: TransferRetries = {
  stage: { totalDurationMs: HOUR_MS, maximumIntervalMs: 15_000 },
  reversal: { totalDurationMs: 24 * HOUR_MS, maximumIntervalMs: 60_000 },
};

export const transferState = new Attribute("transfer-state", jsonCodec<TransferState>());

function reference(context: Context, transfer: Transfer, stage: MutationStage): string {
  return `warehouse-transfer:${transfer.transferId}:${context.runId}:${stage}`;
}

function reversingStage(context: Context): MutationStage {
  const state = transferState.get(context);
  if (state?.status !== "in_progress" || state.stage !== "reversing") {
    throw new Error("The transfer has no recorded reversal stage.");
  }
  return state.failedStage;
}

// dex:group group-id:validation group-label:"Check stock"
// dex:explanation text:"Read source stock and refuse transfers with insufficient units."
class CheckStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly warehouse: Warehouse, private readonly retry: RetryPolicy) {}

  getStepType(): string { return "CheckStock"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: STAGE_TIMEOUT_MS,
      executeRetry: this.retry,
      executeFailure: ExecuteFailure.proceedTo(RecordStockCheckFailure),
    };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    const availableUnits = await this.warehouse.stock(transfer, context.cancellationSignal);
    if (availableUnits < transfer.quantity) {
      const outcome = { status: "refused", reason: "insufficient_stock", availableUnits } as const;
      transferState.set(context, outcome);
      return gracefulComplete(outcome);
    }
    transferState.set(context, { status: "in_progress", stage: "dispatch_note" });
    return goTo(WriteDispatchNote, transfer);
  }
}

class WarehouseMutation {
  constructor(private readonly warehouse: Warehouse, private readonly retry: RetryPolicy) {}

  options(): StepOptions {
    return { executeMethodTimeoutMs: STAGE_TIMEOUT_MS, executeRetry: this.retry };
  }

  perform(context: Context, transfer: Transfer, stage: MutationStage): Promise<void> {
    return this.warehouse.apply(stage, transfer, reference(context, transfer, stage), context.cancellationSignal);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly mutation: WarehouseMutation) {}

  getStepType(): string { return "WriteDispatchNote"; }

  getStepOptions(): StepOptions {
    return { ...this.mutation.options(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.mutation.perform(context, transfer, "dispatch_note");
    transferState.set(context, { status: "in_progress", stage: "remove_stock" });
    return goTo(RemoveSourceStock, transfer);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Remove the transfer quantity from the source warehouse."
class RemoveSourceStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly mutation: WarehouseMutation) {}

  getStepType(): string { return "RemoveSourceStock"; }

  getStepOptions(): StepOptions {
    return { ...this.mutation.options(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.mutation.perform(context, transfer, "remove_stock");
    transferState.set(context, { status: "in_progress", stage: "arrival_note" });
    return goTo(WriteArrivalNote, transfer);
  }
}

// dex:group group-id:arrival group-label:"Receive"
// dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly mutation: WarehouseMutation) {}

  getStepType(): string { return "WriteArrivalNote"; }

  getStepOptions(): StepOptions {
    return { ...this.mutation.options(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.mutation.perform(context, transfer, "arrival_note");
    transferState.set(context, { status: "in_progress", stage: "add_stock" });
    return goTo(AddDestinationStock, transfer);
  }
}

// dex:group group-id:arrival group-label:"Receive"
// dex:explanation text:"Add the transfer quantity to the destination warehouse and complete the transfer."
class AddDestinationStock implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly mutation: WarehouseMutation) {}

  getStepType(): string { return "AddDestinationStock"; }

  getStepOptions(): StepOptions {
    return { ...this.mutation.options(), executeFailure: ExecuteFailure.proceedTo(BeginReversal) };
  }

  async execute(context: Context, transfer: Transfer): Promise<StepDecision> {
    await this.mutation.perform(context, transfer, "add_stock");
    const outcome = { status: "completed" } as const;
    transferState.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:validation group-label:"Check stock"
// dex:explanation text:"Mark the transfer failed when source stock cannot be checked."
class RecordStockCheckFailure implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  getStepType(): string { return "RecordStockCheckFailure"; }

  execute(context: Context): StepDecision {
    transferState.set(context, { status: "failed", failedStage: "check_stock", reversal: "not_needed" });
    return forceFail("Source stock check exhausted its retries.");
  }
}

// dex:group group-id:recovery group-label:"Reverse transfer"
// dex:explanation text:"Record the failed mutation and start reversal of the transfer."
class BeginReversal implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  getStepType(): string { return "BeginReversal"; }

  execute(context: Context, transfer: Transfer): StepDecision {
    const previous = transferState.get(context);
    if (previous?.status !== "in_progress" || previous.stage === "check_stock" || previous.stage === "reversing") {
      throw new Error("The transfer has no recorded mutation to reverse.");
    }
    transferState.set(context, { status: "in_progress", stage: "reversing", failedStage: previous.stage });
    return goTo(ReverseTransfer, transfer);
  }
}

// dex:group group-id:recovery group-label:"Reverse transfer"
// dex:explanation text:"Reverse the uncertain mutation and all preceding mutations using their original references."
class ReverseTransfer implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  constructor(private readonly warehouse: Warehouse, private readonly retry: RetryPolicy) {}

  getStepType(): string { return "ReverseTransfer"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: REVERSAL_TIMEOUT_MS,
      executeRetry: this.retry,
      executeFailure: ExecuteFailure.proceedTo(RecordUnconfirmedReversal),
    };
  }

  waitFor(): Wait {
    // Give any canceled HTTP attempt time to settle before reversing its reference.
    return Wait.until(Timer.byDuration(REVERSAL_SETTLE_MS));
  }

  async execute(context: AsyncContext, transfer: Transfer): Promise<StepDecision> {
    const failedStage = reversingStage(context);
    const stages = mutationStages.slice(0, mutationStages.indexOf(failedStage) + 1).reverse();
    const confirmed = new Set(context.getLastHeartbeatValue<MutationStage[]>() ?? []);
    const errors: unknown[] = [];
    for (const stage of stages) {
      context.cancellationSignal.throwIfAborted();
      if (confirmed.has(stage)) continue;

      try {
        await this.warehouse.reverse(transfer.transferId, reference(context, transfer, stage), context.cancellationSignal);
      } catch (error) {
        errors.push(error);
        continue;
      }
      confirmed.add(stage);
      await context.recordHeartbeat([...confirmed]);
    }

    if (errors.length) throw new AggregateError(errors, "One or more warehouse reversals were not confirmed.");
    transferState.set(context, { status: "failed", failedStage, reversal: "completed" });
    return forceFail("A warehouse stage exhausted its retries. The transfer was reversed.");
  }
}

// dex:group group-id:recovery group-label:"Reverse transfer"
// dex:explanation text:"Mark the transfer failed and surface that the warehouse reversal is unconfirmed."
class RecordUnconfirmedReversal implements Step<Transfer> {
  readonly inputCodec = transferCodec;

  getStepType(): string { return "RecordUnconfirmedReversal"; }

  execute(context: Context): StepDecision {
    transferState.set(context, { status: "failed", failedStage: reversingStage(context), reversal: "unconfirmed" });
    return forceFail("The warehouse reversal exhausted its retries.");
  }
}

export class WarehouseTransferFlow implements Flow<Transfer> {
  private readonly checkStock: CheckStock;
  private readonly writeDispatchNote: WriteDispatchNote;
  private readonly removeSourceStock: RemoveSourceStock;
  private readonly writeArrivalNote: WriteArrivalNote;
  private readonly addDestinationStock: AddDestinationStock;
  private readonly reverseTransfer: ReverseTransfer;
  private readonly beginReversal = new BeginReversal();
  private readonly recordStockCheckFailure = new RecordStockCheckFailure();
  private readonly recordUnconfirmedReversal = new RecordUnconfirmedReversal();

  constructor(warehouse: Warehouse, retries: TransferRetries = defaultRetries) {
    const mutation = new WarehouseMutation(warehouse, retries.stage);
    this.checkStock = new CheckStock(warehouse, retries.stage);
    this.writeDispatchNote = new WriteDispatchNote(mutation);
    this.removeSourceStock = new RemoveSourceStock(mutation);
    this.writeArrivalNote = new WriteArrivalNote(mutation);
    this.addDestinationStock = new AddDestinationStock(mutation);
    this.reverseTransfer = new ReverseTransfer(warehouse, retries.reversal);
  }

  getFlowType(): string { return "WarehouseTransferFlow"; }

  getSteps(): StepList<Transfer> {
    return StepList.startStep(this.checkStock).otherSteps(
      this.writeDispatchNote, this.removeSourceStock, this.writeArrivalNote, this.addDestinationStock,
      this.recordStockCheckFailure, this.beginReversal, this.reverseTransfer, this.recordUnconfirmedReversal,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferState] };
  }
}

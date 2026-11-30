import {
  Attribute,
  ExecuteFailure,
  gracefulComplete,
  goTo,
  IndexType,
  jsonCodec,
  stringCodec,
  StepList,
} from "@superdurable/dex";
import type { AsyncContext, Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions } from "@superdurable/dex";
import type { WarehouseSystem } from "./warehouse.js";

export interface TransferRequest {
  readonly transferId: string;
  readonly productId: string;
  readonly sourceWarehouseId: string;
  readonly destinationWarehouseId: string;
  readonly quantity: number;
  readonly note?: string;
}

export type TransferStatus = "in_progress" | "completed" | "refused" | "failed";

export const transferRequestCodec = jsonCodec<TransferRequest>({
  typeName: "TransferRequest",
  decode: (value) => {
    const v = value as Partial<TransferRequest>;
    if (
      typeof v.transferId !== "string" || typeof v.productId !== "string" ||
      typeof v.sourceWarehouseId !== "string" || typeof v.destinationWarehouseId !== "string" ||
      typeof v.quantity !== "number" || (v.note !== undefined && typeof v.note !== "string")
    ) {
      throw new TypeError("invalid TransferRequest");
    }
    return v as TransferRequest;
  },
});

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

// dex:indexed-attribute attribute-key:transfer-status index-key:keyword1 index-type:keyword value-type:string description:"Transfer status: in_progress, completed, refused or failed"
const transferStatus = new Attribute("transfer-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
const transferDetail = new Attribute("transfer-detail", stringCodec);

/** Each stage is retried for up to one hour, then its failure route reverses the work. */
function stageOptions(onFailure: StepOptions["executeFailure"]): StepOptions {
  return {
    executeMethodTimeoutMs: 30_000,
    executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: HOUR_MS },
    executeDurability: "sync",
    executeFailure: onFailure,
  };
}

/** A reversal is retried for up to one day. */
function reversalOptions(): StepOptions {
  return {
    executeMethodTimeoutMs: 30_000,
    executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 300_000, totalDurationMs: DAY_MS },
    executeDurability: "sync",
    executeFailure: ExecuteFailure.proceedTo(MarkReversalIncomplete),
  };
}

// Stable operation references: the same reference is always one warehouse operation.
const ref = (context: Context, stage: string): string => `${context.flowId}:${stage}`;
const reverseRef = (context: Context, stage: string): string => `${context.flowId}:${stage}:reverse`;

function dispatchText(t: TransferRequest): string {
  return `Dispatch ${t.quantity} x ${t.productId} to ${t.destinationWarehouseId}` + (t.note ? ` (${t.note})` : "");
}
function arrivalText(t: TransferRequest): string {
  return `Arrival ${t.quantity} x ${t.productId} from ${t.sourceWarehouseId}` + (t.note ? ` (${t.note})` : "");
}

/** Reverse stages, newest first. The stage that failed is included: it may have been applied before a timeout. */
async function reverseStages(
  warehouse: WarehouseSystem,
  context: Context,
  t: TransferRequest,
  stages: readonly ("dispatch-note" | "remove-units" | "arrival-note" | "add-units")[],
): Promise<void> {
  const src = (s: string) => ({ reference: reverseRef(context, s), warehouseId: t.sourceWarehouseId });
  const dst = (s: string) => ({ reference: reverseRef(context, s), warehouseId: t.destinationWarehouseId });
  for (const stage of stages) {
    if (stage === "add-units") await warehouse.reverseAddUnits(dst(stage), ref(context, stage));
    else if (stage === "arrival-note") await warehouse.reverseLedgerNote(dst(stage), ref(context, stage));
    else if (stage === "remove-units") await warehouse.reverseRemoveUnits(src(stage), ref(context, stage));
    else await warehouse.reverseLedgerNote(src(stage), ref(context, stage));
  }
  transferStatus.set(context, "failed");
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Check that the source warehouse holds enough units, or refuse the transfer."
class CheckSourceStock implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "CheckSourceStock";
  }
  public getStepOptions(): StepOptions {
    return stageOptions(ExecuteFailure.proceedTo(MarkTransferFailedBeforeChanges));
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    transferStatus.set(context, "in_progress");
    if (!Number.isInteger(t.quantity) || t.quantity <= 0 || t.sourceWarehouseId === t.destinationWarehouseId) {
      transferStatus.set(context, "refused");
      transferDetail.set(context, "invalid transfer request");
      return gracefulComplete("refused");
    }
    const available = await this.warehouse.getStock(t.sourceWarehouseId, t.productId);
    if (available < t.quantity) {
      transferStatus.set(context, "refused");
      transferDetail.set(context, `insufficient stock: ${available} available, ${t.quantity} requested`);
      return gracefulComplete("refused");
    }
    transferDetail.set(context, "dispatch note");
    return goTo(WriteDispatchNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "WriteDispatchNote";
  }
  public getStepOptions(): StepOptions {
    return stageOptions(ExecuteFailure.proceedTo(ReverseFromDispatchNote));
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.warehouse.writeLedgerNote(
      { reference: ref(context, "dispatch-note"), warehouseId: t.sourceWarehouseId },
      dispatchText(t),
    );
    transferDetail.set(context, "removing units from source");
    return goTo(RemoveUnitsFromSource, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Remove the units from the source warehouse."
class RemoveUnitsFromSource implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "RemoveUnitsFromSource";
  }
  public getStepOptions(): StepOptions {
    return stageOptions(ExecuteFailure.proceedTo(ReverseFromSourceRemoval));
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.warehouse.removeUnits(
      { reference: ref(context, "remove-units"), warehouseId: t.sourceWarehouseId },
      t.productId,
      t.quantity,
    );
    transferDetail.set(context, "arrival note");
    return goTo(WriteArrivalNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "WriteArrivalNote";
  }
  public getStepOptions(): StepOptions {
    return stageOptions(ExecuteFailure.proceedTo(ReverseFromArrivalNote));
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.warehouse.writeLedgerNote(
      { reference: ref(context, "arrival-note"), warehouseId: t.destinationWarehouseId },
      arrivalText(t),
    );
    transferDetail.set(context, "adding units to destination");
    return goTo(AddUnitsToDestination, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddUnitsToDestination implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "AddUnitsToDestination";
  }
  public getStepOptions(): StepOptions {
    return stageOptions(ExecuteFailure.proceedTo(ReverseFromDestinationAddition));
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.warehouse.addUnits(
      { reference: ref(context, "add-units"), warehouseId: t.destinationWarehouseId },
      t.productId,
      t.quantity,
    );
    transferStatus.set(context, "completed");
    transferDetail.set(context, "done");
    return gracefulComplete("completed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Mark the transfer failed when the stock check never succeeded; nothing was changed."
class MarkTransferFailedBeforeChanges implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public getStepType(): string {
    return "MarkTransferFailedBeforeChanges";
  }
  public execute(context: Context, _t: TransferRequest): StepDecision {
    transferStatus.set(context, "failed");
    transferDetail.set(context, "stock check unavailable; nothing was changed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Reverse the dispatch note after the dispatch stage failed, then mark the transfer failed."
class ReverseFromDispatchNote implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "ReverseFromDispatchNote";
  }
  public getStepOptions(): StepOptions {
    return reversalOptions();
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    transferDetail.set(context, "reversing after dispatch note failure");
    await reverseStages(this.warehouse, context, t, ["dispatch-note"]);
    transferDetail.set(context, "reversed after dispatch note failure");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Reverse the source removal and dispatch note after the removal stage failed, then mark the transfer failed."
class ReverseFromSourceRemoval implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "ReverseFromSourceRemoval";
  }
  public getStepOptions(): StepOptions {
    return reversalOptions();
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    transferDetail.set(context, "reversing after source removal failure");
    await reverseStages(this.warehouse, context, t, ["remove-units", "dispatch-note"]);
    transferDetail.set(context, "reversed after source removal failure");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Reverse the arrival note, source removal and dispatch note after the arrival stage failed, then mark the transfer failed."
class ReverseFromArrivalNote implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "ReverseFromArrivalNote";
  }
  public getStepOptions(): StepOptions {
    return reversalOptions();
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    transferDetail.set(context, "reversing after arrival note failure");
    await reverseStages(this.warehouse, context, t, ["arrival-note", "remove-units", "dispatch-note"]);
    transferDetail.set(context, "reversed after arrival note failure");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Reverse every stage after the destination addition failed, then mark the transfer failed."
class ReverseFromDestinationAddition implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(private readonly warehouse: WarehouseSystem) {}
  public getStepType(): string {
    return "ReverseFromDestinationAddition";
  }
  public getStepOptions(): StepOptions {
    return reversalOptions();
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    transferDetail.set(context, "reversing after destination addition failure");
    await reverseStages(this.warehouse, context, t, ["add-units", "arrival-note", "remove-units", "dispatch-note"]);
    transferDetail.set(context, "reversed after destination addition failure");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Record that a reversal could not finish within a day, so an operator must reconcile the warehouses."
class MarkReversalIncomplete implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public getStepType(): string {
    return "MarkReversalIncomplete";
  }
  public execute(context: Context, _t: TransferRequest): StepDecision {
    transferStatus.set(context, "failed");
    transferDetail.set(context, "REVERSAL INCOMPLETE: operator must reconcile stock and ledgers");
    return gracefulComplete("failed-reversal-incomplete");
  }
}

export class WarehouseTransferFlow implements Flow<TransferRequest> {
  private readonly checkSourceStock: CheckSourceStock;
  private readonly writeDispatchNote: WriteDispatchNote;
  private readonly removeUnitsFromSource: RemoveUnitsFromSource;
  private readonly writeArrivalNote: WriteArrivalNote;
  private readonly addUnitsToDestination: AddUnitsToDestination;
  private readonly markTransferFailedBeforeChanges = new MarkTransferFailedBeforeChanges();
  private readonly reverseFromDispatchNote: ReverseFromDispatchNote;
  private readonly reverseFromSourceRemoval: ReverseFromSourceRemoval;
  private readonly reverseFromArrivalNote: ReverseFromArrivalNote;
  private readonly reverseFromDestinationAddition: ReverseFromDestinationAddition;
  private readonly markReversalIncomplete = new MarkReversalIncomplete();

  public constructor(warehouse: WarehouseSystem) {
    this.checkSourceStock = new CheckSourceStock(warehouse);
    this.writeDispatchNote = new WriteDispatchNote(warehouse);
    this.removeUnitsFromSource = new RemoveUnitsFromSource(warehouse);
    this.writeArrivalNote = new WriteArrivalNote(warehouse);
    this.addUnitsToDestination = new AddUnitsToDestination(warehouse);
    this.reverseFromDispatchNote = new ReverseFromDispatchNote(warehouse);
    this.reverseFromSourceRemoval = new ReverseFromSourceRemoval(warehouse);
    this.reverseFromArrivalNote = new ReverseFromArrivalNote(warehouse);
    this.reverseFromDestinationAddition = new ReverseFromDestinationAddition(warehouse);
  }

  public getFlowType(): string {
    return "WarehouseTransferFlow";
  }

  public getSteps(): StepList<TransferRequest> {
    return StepList.startStep(this.checkSourceStock).otherSteps(
      this.writeDispatchNote,
      this.removeUnitsFromSource,
      this.writeArrivalNote,
      this.addUnitsToDestination,
      this.markTransferFailedBeforeChanges,
      this.reverseFromDispatchNote,
      this.reverseFromSourceRemoval,
      this.reverseFromArrivalNote,
      this.reverseFromDestinationAddition,
      this.markReversalIncomplete,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferStatus, transferDetail] };
  }
}

export { transferStatus, transferDetail };

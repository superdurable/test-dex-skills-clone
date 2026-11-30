import {
  Attribute, ExecuteFailure, jsonCodec, gracefulComplete, goTo, StepList, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { refs, warehouse, type TransferData } from "./warehouse.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export const transferCodec = jsonCodec<TransferData>({
  typeName: "TransferData",
  decode: (v) => {
    const t = v as Partial<TransferData>;
    if (typeof t.transferId !== "string" || typeof t.source !== "string" || typeof t.destination !== "string" ||
        typeof t.product !== "string" || typeof t.quantity !== "number") throw new TypeError("invalid transfer");
    return { transferId: t.transferId, source: t.source, destination: t.destination, product: t.product,
             quantity: t.quantity, ...(typeof t.note === "string" ? { note: t.note } : {}) };
  },
});

// Staff-visible state: "in_progress" | "completed" | "refused" | "failed"
export const transferStatus = new Attribute("transfer-status", stringCodec);
export const transferDetail = new Attribute("transfer-detail", stringCodec);

// Keep trying each stage for up to 1 hour (attempts are unlimited within that time).
const stageOptions = (failure: ExecuteFailure): StepOptions => ({
  executeMethodTimeoutMs: 60_000,
  heartbeatTimeoutMs: 60_000,
  executeRetry: { totalDurationMs: HOUR },
  executeFailure: failure,
});

// dex:group group-id:check group-label:"Check stock"
// dex:explanation text:"Refuse the transfer, changing nothing, when the source lacks enough units."
class CheckStock implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "CheckStock"; }
  getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(MarkFailed)); }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    if (!Number.isInteger(t.quantity) || t.quantity <= 0 || t.source === t.destination) {
      transferStatus.set(context, "refused");
      transferDetail.set(context, "invalid transfer: quantity must be a positive integer and warehouses must differ");
      return gracefulComplete("refused");
    }
    const units = await warehouse.stock(t.source, t.product, context.cancellationSignal);
    if (units < t.quantity) {
      transferStatus.set(context, "refused");
      transferDetail.set(context, `insufficient stock: ${units} available, ${t.quantity} requested`);
      return gracefulComplete("refused");
    }
    return goTo(WriteDispatchNote, t);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Write the dispatch note in the source warehouse's ledger."
class WriteDispatchNote implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "WriteDispatchNote"; }
  getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(compensations[0]!)); }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    await warehouse.ledgerNote(t, "dispatch", refs.dispatch(t.transferId), context.cancellationSignal);
    return goTo(RemoveUnits, t);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Remove the units from the source warehouse."
class RemoveUnits implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "RemoveUnits"; }
  getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(compensations[1]!)); }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    await warehouse.removeUnits(t, refs.removal(t.transferId), context.cancellationSignal);
    return goTo(WriteArrivalNote, t);
  }
}

// dex:group group-id:arrival group-label:"Arrival"
// dex:explanation text:"Write the arrival note in the destination warehouse's ledger."
class WriteArrivalNote implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "WriteArrivalNote"; }
  getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(compensations[2]!)); }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    await warehouse.ledgerNote(t, "arrival", refs.arrival(t.transferId), context.cancellationSignal);
    return goTo(AddUnits, t);
  }
}

// dex:group group-id:arrival group-label:"Arrival"
// dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddUnits implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "AddUnits"; }
  getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(compensations[3]!)); }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    await warehouse.addUnits(t, refs.addition(t.transferId), context.cancellationSignal);
    transferStatus.set(context, "completed");
    transferDetail.set(context, "all four stages done");
    return gracefulComplete("completed");
  }
}

// Reverses the failed stage and every earlier stage, newest first. A reversal of an operation that
// was never applied (e.g. the stage that failed) changes nothing, and each reversal has a stable
// reference, so repeating it is safe. Keeps trying for up to 1 day.
class Compensate implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  constructor(private readonly type: string, private readonly originals: (id: string) => string[]) {}
  getStepType() { return this.type; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { totalDurationMs: DAY },
      executeFailure: ExecuteFailure.proceedTo(MarkCompensationIncomplete),
    };
  }
  async execute(context: AsyncContext, t: TransferData): Promise<StepDecision> {
    for (const original of this.originals(t.transferId)) {
      await warehouse.reverse(t, original, context.cancellationSignal);
    }
    transferStatus.set(context, "failed");
    transferDetail.set(context, "a stage kept failing for 1 hour; all earlier stages were reversed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:failure group-label:"Failure"
// dex:explanation text:"Mark the transfer failed when nothing had been applied yet."
class MarkFailed implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "MarkFailed"; }
  execute(context: Context, _t: TransferData): StepDecision {
    transferStatus.set(context, "failed");
    transferDetail.set(context, "warehouse system unavailable for 1 hour; nothing had been changed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:failure group-label:"Failure"
// dex:explanation text:"Reversal could not finish within 1 day; mark failed and flag for manual follow-up."
class MarkCompensationIncomplete implements Step<TransferData> {
  public readonly inputCodec = transferCodec;
  getStepType() { return "MarkCompensationIncomplete"; }
  execute(context: Context, _t: TransferData): StepDecision {
    transferStatus.set(context, "failed");
    transferDetail.set(context, "failed; reversal did not finish within 1 day, manual reconciliation needed");
    return gracefulComplete("failed-reversal-incomplete");
  }
}

const o = refs;
const compensations = [
  new Compensate("CompensateDispatch", (id) => [o.dispatch(id)]),
  new Compensate("CompensateRemoval", (id) => [o.removal(id), o.dispatch(id)]),
  new Compensate("CompensateArrival", (id) => [o.arrival(id), o.removal(id), o.dispatch(id)]),
  new Compensate("CompensateAddition", (id) => [o.addition(id), o.arrival(id), o.removal(id), o.dispatch(id)]),
];

export class TransferFlow implements Flow<TransferData> {
  private readonly check = new CheckStock();
  private readonly dispatch = new WriteDispatchNote();
  private readonly remove = new RemoveUnits();
  private readonly arrival = new WriteArrivalNote();
  private readonly add = new AddUnits();
  private readonly markFailed = new MarkFailed();
  private readonly markIncomplete = new MarkCompensationIncomplete();
  getFlowType() { return "WarehouseTransferFlow"; }
  getSteps(): StepList<TransferData> {
    return StepList.startStep(this.check).otherSteps(
      this.dispatch, this.remove, this.arrival, this.add, ...compensations, this.markFailed, this.markIncomplete);
  }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [transferStatus, transferDetail] }; }
}

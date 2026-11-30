import {
  Attribute, ExecuteFailure, gracefulComplete, goTo, jsonCodec, StepList, StepRef, stringCodec,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { WarehouseApi } from "./warehouse.js";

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
    const c = value as Partial<TransferRequest>;
    if (
      typeof c.transferId !== "string" || typeof c.productId !== "string" ||
      typeof c.sourceWarehouseId !== "string" || typeof c.destinationWarehouseId !== "string" ||
      typeof c.quantity !== "number" || !Number.isInteger(c.quantity) || c.quantity <= 0 ||
      (c.note !== undefined && typeof c.note !== "string")
    ) {
      throw new TypeError("invalid TransferRequest");
    }
    return c as TransferRequest;
  },
});

/** What staff see: the stage in words, updated with every step. */
export const transferStatus = new Attribute("transfer-status", stringCodec);
export const transferDetail = new Attribute("transfer-detail", stringCodec);

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long each forward stage / each reversal keeps being retried. Defaults: 1 hour / 1 day. */
export interface RetryBudget { readonly stageRetryMs: number; readonly reversalRetryMs: number }
export const defaultRetryBudget: RetryBudget = { stageRetryMs: HOUR_MS, reversalRetryMs: DAY_MS };

const ATTEMPT_TIMEOUT_MS = 30_000;

/** Keep trying for `totalDurationMs`, backing off up to one minute between tries. */
function options(totalDurationMs: number, failureStep: string): StepOptions {
  return {
    executeMethodTimeoutMs: ATTEMPT_TIMEOUT_MS,
    executeRetry: { totalDurationMs, maximumIntervalMs: 60_000 },
    executeFailure: ExecuteFailure.proceedTo(new StepRef(failureStep)),
  };
}

const ref = (context: Context, stage: string) => `${context.flowId}:${stage}`;
const set = (context: Context, status: TransferStatus, detail: string) => {
  transferStatus.set(context, status);
  transferDetail.set(context, detail);
};

// Stage references. Each warehouse operation uses one stable reference, so retries are one operation.
const DISPATCH = "dispatch-note";
const REMOVE = "remove-units";
const ARRIVAL = "arrival-note";
const ADD = "add-units";

abstract class TransferStep implements Step<TransferRequest> {
  public readonly inputCodec = transferRequestCodec;
  public constructor(protected readonly warehouse: WarehouseApi, protected readonly budget: RetryBudget) {}
  public abstract getStepType(): string;
  public abstract execute(context: Context, request: TransferRequest): StepDecision | Promise<StepDecision>;
}

// dex:group group-id:check group-label:"Check stock"
// dex:explanation text:"Refuses the transfer without changes when the source lacks the units."
class CheckStock extends TransferStep {
  public getStepType() { return "CheckStock"; }
  public getStepOptions(): StepOptions { return options(this.budget.stageRetryMs, "MarkFailed"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    const available = await this.warehouse.getStock(r.sourceWarehouseId, r.productId);
    if (available < r.quantity) {
      set(context, "refused", `source has ${available}, transfer needs ${r.quantity}`);
      return gracefulComplete("refused");
    }
    set(context, "in_progress", "dispatch note");
    return goTo(new StepRef("WriteDispatchNote"), r);
  }
}

// dex:group group-id:forward group-label:"Move stock"
// dex:explanation text:"Writes the dispatch note in the source ledger."
class WriteDispatchNote extends TransferStep {
  public getStepType() { return "WriteDispatchNote"; }
  public getStepOptions(): StepOptions { return options(this.budget.stageRetryMs, "MarkFailed"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.writeLedgerNote(r.sourceWarehouseId, ref(context, DISPATCH),
      `dispatch ${r.quantity} x ${r.productId} to ${r.destinationWarehouseId}${r.note ? `: ${r.note}` : ""}`);
    set(context, "in_progress", "removing units from source");
    return goTo(new StepRef("RemoveFromSource"), r);
  }
}

// dex:group group-id:forward group-label:"Move stock"
// dex:explanation text:"Removes the units from the source warehouse."
class RemoveFromSource extends TransferStep {
  public getStepType() { return "RemoveFromSource"; }
  public getStepOptions(): StepOptions { return options(this.budget.stageRetryMs, "UndoDispatchNote"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.removeUnits(r.sourceWarehouseId, r.productId, r.quantity, ref(context, REMOVE));
    set(context, "in_progress", "arrival note");
    return goTo(new StepRef("WriteArrivalNote"), r);
  }
}

// dex:group group-id:forward group-label:"Move stock"
// dex:explanation text:"Writes the arrival note in the destination ledger."
class WriteArrivalNote extends TransferStep {
  public getStepType() { return "WriteArrivalNote"; }
  public getStepOptions(): StepOptions { return options(this.budget.stageRetryMs, "UndoRemoveFromSource"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.writeLedgerNote(r.destinationWarehouseId, ref(context, ARRIVAL),
      `arrival ${r.quantity} x ${r.productId} from ${r.sourceWarehouseId}${r.note ? `: ${r.note}` : ""}`);
    set(context, "in_progress", "adding units to destination");
    return goTo(new StepRef("AddToDestination"), r);
  }
}

// dex:group group-id:forward group-label:"Move stock"
// dex:explanation text:"Adds the units to the destination warehouse and completes the transfer."
class AddToDestination extends TransferStep {
  public getStepType() { return "AddToDestination"; }
  public getStepOptions(): StepOptions { return options(this.budget.stageRetryMs, "UndoArrivalNote"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.addUnits(r.destinationWarehouseId, r.productId, r.quantity, ref(context, ADD));
    set(context, "completed", "done");
    return gracefulComplete("completed");
  }
}

// Reversal chain, newest stage first. A failing stage routes to the undo of the stage before it.
// The stage that failed is not reversed: it never reported success.

// dex:group group-id:reverse group-label:"Reverse"
// dex:explanation text:"Reverses the arrival note in the destination ledger."
class UndoArrivalNote extends TransferStep {
  public getStepType() { return "UndoArrivalNote"; }
  public getStepOptions(): StepOptions { return options(this.budget.reversalRetryMs, "ReversalAbandoned"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.reverseLedgerNote(r.destinationWarehouseId, ref(context, `${ARRIVAL}:undo`), ref(context, ARRIVAL));
    return goTo(new StepRef("UndoRemoveFromSource"), r);
  }
}

// dex:group group-id:reverse group-label:"Reverse"
// dex:explanation text:"Puts the removed units back into the source warehouse."
class UndoRemoveFromSource extends TransferStep {
  public getStepType() { return "UndoRemoveFromSource"; }
  public getStepOptions(): StepOptions { return options(this.budget.reversalRetryMs, "ReversalAbandoned"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.addUnits(r.sourceWarehouseId, r.productId, r.quantity, ref(context, `${REMOVE}:undo`));
    return goTo(new StepRef("UndoDispatchNote"), r);
  }
}

// dex:group group-id:reverse group-label:"Reverse"
// dex:explanation text:"Reverses the dispatch note in the source ledger."
class UndoDispatchNote extends TransferStep {
  public getStepType() { return "UndoDispatchNote"; }
  public getStepOptions(): StepOptions { return options(this.budget.reversalRetryMs, "ReversalAbandoned"); }
  public async execute(context: Context, r: TransferRequest): Promise<StepDecision> {
    await this.warehouse.reverseLedgerNote(r.sourceWarehouseId, ref(context, `${DISPATCH}:undo`), ref(context, DISPATCH));
    return goTo(new StepRef("MarkFailed"), r);
  }
}

// dex:group group-id:reverse group-label:"Reverse"
// dex:explanation text:"Marks the transfer failed after stock and ledgers are restored."
class MarkFailed extends TransferStep {
  public getStepType() { return "MarkFailed"; }
  public execute(context: Context): StepDecision {
    set(context, "failed", "a stage could not complete within 1 hour; all completed stages were reversed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:reverse group-label:"Reverse"
// dex:explanation text:"Marks the transfer failed when a reversal could not finish within 1 day."
class ReversalAbandoned extends TransferStep {
  public getStepType() { return "ReversalAbandoned"; }
  public execute(context: Context): StepDecision {
    set(context, "failed", "reversal did not finish within 1 day; stock and ledgers need manual correction");
    return gracefulComplete("failed");
  }
}

export class TransferFlow implements Flow<TransferRequest> {
  private readonly steps: readonly TransferStep[];
  private readonly checkStock: CheckStock;

  public constructor(warehouse: WarehouseApi, budget: RetryBudget = defaultRetryBudget) {
    this.checkStock = new CheckStock(warehouse, budget);
    this.steps = [
      new WriteDispatchNote(warehouse, budget), new RemoveFromSource(warehouse, budget),
      new WriteArrivalNote(warehouse, budget), new AddToDestination(warehouse, budget),
      new UndoArrivalNote(warehouse, budget), new UndoRemoveFromSource(warehouse, budget),
      new UndoDispatchNote(warehouse, budget), new MarkFailed(warehouse, budget), new ReversalAbandoned(warehouse, budget),
    ];
  }

  public getFlowType(): string { return "TransferFlow"; }

  public getSteps(): StepList<TransferRequest> {
    return StepList.startStep(this.checkStock).otherSteps(...this.steps);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferStatus, transferDetail] };
  }
}

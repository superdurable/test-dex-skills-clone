import {
  Attribute, ExecuteFailure, jsonCodec, stringCodec, gracefulComplete, goTo,
  StepList,
  type Context, type AsyncContext, type Flow, type Step, type StepDecision, type StepOptions, type PersistenceSchema,
} from "@superdurable/dex";
import type { WarehouseClient } from "./warehouse.js";

export interface TransferRequest {
  readonly transferId: string;
  readonly source: string;
  readonly destination: string;
  readonly product: string;
  readonly quantity: number;
  readonly note?: string;
}

export type TransferStatus = "in_progress" | "completed" | "refused" | "failed";

export const transferCodec = jsonCodec<TransferRequest>({
  typeName: "TransferRequest",
  decode: (v) => {
    const c = v as Partial<TransferRequest>;
    if (typeof c.transferId !== "string" || typeof c.source !== "string" || typeof c.destination !== "string" ||
        typeof c.product !== "string" || typeof c.quantity !== "number") {
      throw new TypeError("invalid TransferRequest");
    }
    return c as TransferRequest;
  },
});

export const statusAttr = new Attribute("transfer-status", stringCodec);
export const stageAttr = new Attribute("transfer-stage", stringCodec);
export const detailAttr = new Attribute("transfer-detail", stringCodec);

// Retry limit per stage: 1 hour. TRANSFER_STAGE_RETRY_MS exists only to shorten it for testing.
const HOUR_MS = Number(process.env.TRANSFER_STAGE_RETRY_MS ?? 60 * 60_000);
const DAY_MS = 24 * 60 * 60_000;

// Deterministic references: stable across retries, overlapping attempts and later runs of the same ID.
const ref = (t: TransferRequest, stage: string) => `transfer:${t.transferId}:${stage}`;
const revRef = (t: TransferRequest, stage: string) => `transfer:${t.transferId}:reverse:${stage}`;
const STAGES = ["dispatch-note", "remove-units", "arrival-note", "add-units"] as const;

// Every stage: keep trying for 1 hour (backoff 1s doubling to 100s), then route to compensation.
const stageOptions = (): StepOptions => ({
  executeMethodTimeoutMs: 60_000,
  executeRetry: { totalDurationMs: HOUR_MS },
  executeFailure: ExecuteFailure.proceedTo(ReverseAll),
});

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Checks that the source warehouse holds enough units, or refuses the transfer."
class CheckStock implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "CheckStock"; }
  public getStepOptions(): StepOptions {
    // Read-only, so a failure after 1 hour needs no reversal.
    return { executeMethodTimeoutMs: 60_000, executeRetry: { totalDurationMs: HOUR_MS }, executeFailure: ExecuteFailure.proceedTo(MarkFailedNothingDone) };
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    if (!Number.isInteger(t.quantity) || t.quantity <= 0 || t.source === t.destination) {
      statusAttr.set(context, "refused");
      detailAttr.set(context, "invalid quantity or source equals destination");
      return gracefulComplete("refused");
    }
    const units = await this.wh.stock(t.source, t.product, context.cancellationSignal);
    if (units < t.quantity) {
      statusAttr.set(context, "refused");
      detailAttr.set(context, `insufficient stock: ${units} available, ${t.quantity} requested`);
      return gracefulComplete("refused");
    }
    stageAttr.set(context, "checked");
    return goTo(DispatchNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Writes the dispatch note in the source warehouse ledger."
class DispatchNote implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "DispatchNote"; }
  public getStepOptions() { return stageOptions(); }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.wh.ledgerNote({ reference: ref(t, "dispatch-note"), transferId: t.transferId, warehouse: t.source, noteType: "dispatch", product: t.product, quantity: t.quantity, note: t.note }, context.cancellationSignal);
    stageAttr.set(context, "dispatch-note");
    return goTo(RemoveUnits, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Removes the units from the source warehouse."
class RemoveUnits implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "RemoveUnits"; }
  public getStepOptions() { return stageOptions(); }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.wh.removeUnits({ reference: ref(t, "remove-units"), transferId: t.transferId, warehouse: t.source, product: t.product, quantity: t.quantity }, context.cancellationSignal);
    stageAttr.set(context, "remove-units");
    return goTo(ArrivalNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Writes the arrival note in the destination warehouse ledger."
class ArrivalNote implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "ArrivalNote"; }
  public getStepOptions() { return stageOptions(); }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.wh.ledgerNote({ reference: ref(t, "arrival-note"), transferId: t.transferId, warehouse: t.destination, noteType: "arrival", product: t.product, quantity: t.quantity, note: t.note }, context.cancellationSignal);
    stageAttr.set(context, "arrival-note");
    return goTo(AddUnits, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Adds the units to the destination warehouse and completes the transfer."
class AddUnits implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "AddUnits"; }
  public getStepOptions() { return stageOptions(); }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    await this.wh.addUnits({ reference: ref(t, "add-units"), transferId: t.transferId, warehouse: t.destination, product: t.product, quantity: t.quantity }, context.cancellationSignal);
    stageAttr.set(context, "add-units");
    statusAttr.set(context, "completed");
    return gracefulComplete("completed");
  }
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Reverses all four stages in reverse order; reversing a stage that never ran changes nothing."
class ReverseAll implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly wh: WarehouseClient) {}
  public getStepType() { return "ReverseAll"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 5 * 60_000, executeRetry: { totalDurationMs: DAY_MS }, executeFailure: ExecuteFailure.proceedTo(MarkReversalIncomplete) };
  }
  public async execute(context: AsyncContext, t: TransferRequest): Promise<StepDecision> {
    // Includes the stage that failed: it may have been applied before a timeout. Fixed references make
    // every reversal apply at most once however often this method runs.
    for (const stage of [...STAGES].reverse()) {
      await this.wh.reverse({ reference: revRef(t, stage), originalReference: ref(t, stage), transferId: t.transferId }, context.cancellationSignal);
    }
    statusAttr.set(context, "failed");
    stageAttr.set(context, "reversed");
    detailAttr.set(context, `a stage failed for over 1 hour; ${context.recoveryError?.detail ?? ""}; all stages reversed`.slice(0, 500));
    return gracefulComplete("failed");
  }
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Marks a transfer failed when the pre-check could not run; nothing had changed."
class MarkFailedNothingDone implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "MarkFailedNothingDone"; }
  public execute(context: Context, _t: TransferRequest): StepDecision {
    statusAttr.set(context, "failed");
    detailAttr.set(context, "stock check unavailable for over 1 hour; nothing was changed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Records that the reversal itself could not finish within 1 day and needs an operator."
class MarkReversalIncomplete implements Step<TransferRequest> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "MarkReversalIncomplete"; }
  public execute(context: Context, _t: TransferRequest): StepDecision {
    statusAttr.set(context, "failed");
    stageAttr.set(context, "reversal-incomplete");
    detailAttr.set(context, "reversal could not be completed within 1 day; manual reconciliation required");
    return gracefulComplete("failed");
  }
}

export class TransferFlow implements Flow<TransferRequest> {
  private readonly checkStock: CheckStock;
  private readonly others: Step<TransferRequest>[];
  public constructor(wh: WarehouseClient) {
    this.checkStock = new CheckStock(wh);
    this.others = [new DispatchNote(wh), new RemoveUnits(wh), new ArrivalNote(wh), new AddUnits(wh),
      new ReverseAll(wh), new MarkFailedNothingDone(), new MarkReversalIncomplete()];
  }
  public getFlowType() { return "TransferFlow"; }
  public getSteps(): StepList<TransferRequest> {
    return StepList.startStep(this.checkStock).otherSteps(...this.others);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [statusAttr, stageAttr, detailAttr] };
  }
}

import {
  Attribute, ExecuteFailure, IndexType, jsonCodec, doubleCodec, stringCodec, gracefulComplete, goTo, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type RetryPolicy,
  type Step, type StepDecision, type StepOptions, StepList,
} from "@superdurable/dex";
import { applyStage, reverseStage } from "./stages.ts";
import type { WarehouseService } from "./warehouse-service.ts";

export interface Transfer {
  readonly transferId: string;
  readonly productId: string;
  readonly sourceWarehouseId: string;
  readonly destinationWarehouseId: string;
  readonly quantity: number;
  readonly note?: string;
}

export type TransferStatus = "in-progress" | "completed" | "refused" | "failed";

export const transferCodec = jsonCodec<Transfer>({
  typeName: "Transfer",
  decode: (value) => {
    const c = value as Partial<Transfer>;
    if (
      typeof c.transferId !== "string" || typeof c.productId !== "string" ||
      typeof c.sourceWarehouseId !== "string" || typeof c.destinationWarehouseId !== "string" ||
      typeof c.quantity !== "number" || (c.note !== undefined && typeof c.note !== "string")
    ) {
      throw new TypeError("invalid Transfer");
    }
    return {
      transferId: c.transferId, productId: c.productId, sourceWarehouseId: c.sourceWarehouseId,
      destinationWarehouseId: c.destinationWarehouseId, quantity: c.quantity, note: c.note,
    };
  },
});

// dex:indexed-attribute attribute-key:transfer-status index-key:keyword1 index-type:keyword value-type:string description:"Transfer status"
export const transferStatus = new Attribute("transfer-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
const completedStages = new Attribute("completed-stages", doubleCodec);
const uncertainStage = new Attribute("uncertain-stage", doubleCodec);
const reverseNext = new Attribute("reverse-next", doubleCodec);
export const failureReason = new Attribute("failure-reason", stringCodec);

// Each stage retries for up to 1 hour; the reversal retries for up to 1 day. One attempt is bounded.
const FORWARD_RETRY: RetryPolicy = { initialIntervalMs: 1_000, backoffCoefficient: 2, maximumIntervalMs: 60_000, totalDurationMs: 60 * 60_000 };
const REVERSAL_RETRY: RetryPolicy = { initialIntervalMs: 1_000, backoffCoefficient: 2, maximumIntervalMs: 300_000, totalDurationMs: 24 * 60 * 60_000 };
const ATTEMPT_TIMEOUT_MS = 30_000;

const stageOptions = (failure: ExecuteFailure): StepOptions => ({
  executeMethodTimeoutMs: ATTEMPT_TIMEOUT_MS, executeRetry: FORWARD_RETRY, executeDurability: "sync", executeFailure: failure,
});

// dex:group group-id:check group-label:"Check stock"
// dex:explanation text:"Refuse the transfer when the source warehouse lacks the units, before anything changes."
class CheckStock implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "CheckStock"; }
  public getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(MarkFailed)); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const available = await this.service.getStockLevel(t.sourceWarehouseId, t.productId, context.cancellationSignal);
    if (!Number.isInteger(t.quantity) || t.quantity <= 0 || available < t.quantity) {
      transferStatus.set(context, "refused");
      failureReason.set(context, "source warehouse does not have enough units");
      return gracefulComplete("refused");
    }
    transferStatus.set(context, "in-progress");
    return goTo(WriteDispatchNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "WriteDispatchNote"; }
  public getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(BeginReversal)); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const outcome = await applyStage(this.service, 1, t, context.flowId, context.cancellationSignal);
    if (outcome === "rejected") {
      uncertainStage.set(context, 0);
      reverseNext.set(context, 0);
      return goTo(ReverseStages, t);
    }
    completedStages.set(context, 1);
    return goTo(RemoveFromSource, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Remove the units from the source warehouse."
class RemoveFromSource implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "RemoveFromSource"; }
  public getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(BeginReversal)); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const outcome = await applyStage(this.service, 2, t, context.flowId, context.cancellationSignal);
    if (outcome === "rejected") {
      // The source refused the removal for good (stock changed since the check): undo the dispatch note.
      uncertainStage.set(context, 0);
      reverseNext.set(context, 1);
      failureReason.set(context, "source warehouse refused to remove the units");
      return goTo(ReverseStages, t);
    }
    completedStages.set(context, 2);
    return goTo(WriteArrivalNote, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "WriteArrivalNote"; }
  public getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(BeginReversal)); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    await applyStage(this.service, 3, t, context.flowId, context.cancellationSignal);
    completedStages.set(context, 3);
    return goTo(AddToDestination, t);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddToDestination implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "AddToDestination"; }
  public getStepOptions(): StepOptions { return stageOptions(ExecuteFailure.proceedTo(BeginReversal)); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const outcome = await applyStage(this.service, 4, t, context.flowId, context.cancellationSignal);
    if (outcome === "rejected") {
      uncertainStage.set(context, 0);
      reverseNext.set(context, 3);
      failureReason.set(context, "destination warehouse refused to add the units");
      return goTo(ReverseStages, t);
    }
    completedStages.set(context, 4);
    transferStatus.set(context, "completed");
    return gracefulComplete("completed");
  }
}

// dex:group group-id:rollback group-label:"Roll back"
// dex:explanation text:"Plan the reversal after a stage kept failing: every finished stage, plus the failing stage whose outcome is unknown."
class BeginReversal implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType(): string { return "BeginReversal"; }
  public execute(context: Context, t: Transfer): StepDecision {
    // The failing stage never committed its progress, so it is the one after the last completed stage.
    // Its change may still have been applied (a timeout can follow an applied change), so it is
    // settled and then reversed.
    const failing = (completedStages.get(context) ?? 0) + 1;
    uncertainStage.set(context, failing);
    reverseNext.set(context, failing);
    failureReason.set(context, `stage ${failing} kept failing: ${context.recoveryError?.detail ?? "unavailable"}`);
    return goTo(ReverseStages, t);
  }
}

// dex:group group-id:rollback group-label:"Roll back"
// dex:explanation text:"Reverse one stage per run, from the last stage back to the first, then repeat until none is left."
class ReverseStages implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public constructor(private readonly service: WarehouseService) {}
  public getStepType(): string { return "ReverseStages"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: ATTEMPT_TIMEOUT_MS, executeRetry: REVERSAL_RETRY, executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(MarkReversalIncomplete),
    };
  }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const stage = reverseNext.get(context) ?? 0;
    if (stage <= 0) {
      return goTo(MarkFailed, t);
    }
    let applied = true;
    if (stage === uncertainStage.get(context)) {
      // Repeating the forward call with its own reference applies it at most once, so afterwards
      // the stage is known: reverse it if it applied, skip the reversal if it was refused.
      applied = (await applyStage(this.service, stage, t, context.flowId, context.cancellationSignal)) === "applied";
    }
    if (applied) {
      await reverseStage(this.service, stage, t, context.flowId, context.cancellationSignal);
    }
    reverseNext.set(context, stage - 1);
    return goTo(ReverseStages, t);
  }
}

// dex:group group-id:rollback group-label:"Roll back"
// dex:explanation text:"Mark the transfer failed once stock and ledgers are back as they were."
class MarkFailed implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType(): string { return "MarkFailed"; }
  public execute(context: Context, _t: Transfer): StepDecision {
    transferStatus.set(context, "failed");
    return gracefulComplete("failed");
  }
}

// dex:group group-id:rollback group-label:"Roll back"
// dex:explanation text:"Mark the transfer failed and record that the reversal could not finish within a day."
class MarkReversalIncomplete implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType(): string { return "MarkReversalIncomplete"; }
  public execute(context: Context, _t: Transfer): StepDecision {
    transferStatus.set(context, "failed");
    failureReason.set(context, `reversal incomplete: stages ${reverseNext.get(context) ?? 0} and earlier were not reversed; manual correction needed`);
    return gracefulComplete("failed-reversal-incomplete");
  }
}

export class WarehouseTransferFlow implements Flow<Transfer> {
  private readonly checkStock: CheckStock;
  private readonly writeDispatchNote: WriteDispatchNote;
  private readonly removeFromSource: RemoveFromSource;
  private readonly writeArrivalNote: WriteArrivalNote;
  private readonly addToDestination: AddToDestination;
  private readonly beginReversal = new BeginReversal();
  private readonly reverseStages: ReverseStages;
  private readonly markFailed = new MarkFailed();
  private readonly markReversalIncomplete = new MarkReversalIncomplete();

  public constructor(service: WarehouseService) {
    this.checkStock = new CheckStock(service);
    this.writeDispatchNote = new WriteDispatchNote(service);
    this.removeFromSource = new RemoveFromSource(service);
    this.writeArrivalNote = new WriteArrivalNote(service);
    this.addToDestination = new AddToDestination(service);
    this.reverseStages = new ReverseStages(service);
  }

  public getFlowType(): string { return "WarehouseTransferFlow"; }

  public getSteps(): StepList<Transfer> {
    return StepList.startStep(this.checkStock).otherSteps(
      this.writeDispatchNote, this.removeFromSource, this.writeArrivalNote, this.addToDestination,
      this.beginReversal, this.reverseStages, this.markFailed, this.markReversalIncomplete,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferStatus, completedStages, uncertainStage, reverseNext, failureReason] };
  }

  // dex:field attribute-key:transfer-status value-type:string editable:false description:"Transfer status" ui-slot:status
  // dex:field attribute-key:failure-reason value-type:string editable:false description:"Reason"
  @rpc({ name: "GetDexDisplay", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return { output: { "transfer-status": transferStatus.get(context) ?? null, "failure-reason": failureReason.get(context) ?? null } };
  }
}

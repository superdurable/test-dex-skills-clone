import {
  Attribute, ExecuteFailure, IndexType, StepList, StepRef, gracefulComplete, goTo, jsonCodec, stringCodec, int64Codec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import * as wh from "./warehouse.js";
import type { Transfer } from "./warehouse.js";

// Spec: 1 hour per stage, 1 day for reversal. Env overrides exist only to test the failure path quickly.
const HOUR_MS = Number(process.env.STAGE_RETRY_MS ?? 3_600_000);
const DAY_MS = Number(process.env.REVERSAL_RETRY_MS ?? 24 * 3_600_000);

export const transferCodec = jsonCodec<Transfer>({
  typeName: "Transfer",
  decode: (value) => {
    const t = value as Partial<Transfer>;
    if (typeof t.transferId !== "string" || typeof t.source !== "string" || typeof t.destination !== "string" ||
        typeof t.product !== "string" || typeof t.quantity !== "number") throw new TypeError("invalid Transfer");
    return { transferId: t.transferId, source: t.source, destination: t.destination, product: t.product,
      quantity: t.quantity, ...(typeof t.note === "string" ? { note: t.note } : {}) };
  },
});

// Staff-visible state: in_progress | completed | refused | failed
export const statusAttr = new Attribute("transfer-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
// Human-readable detail (current stage, refusal / failure reason).
export const detailAttr = new Attribute("transfer-detail", stringCodec);
// Number of stages attempted so far (may have been applied): 0..4.
export const stageAttr = new Attribute("transfer-stage", int64Codec);

export const STAGES = ["dispatch-note", "remove-units", "arrival-note", "add-units"] as const;
export const opRef = (id: string, stage: string) => `${id}:${stage}`;
export const reversalRef = (id: string, stage: string) => `${id}:reverse:${stage}`;

const stageOptions = (): StepOptions => ({
  executeMethodTimeoutMs: 120_000,
  // Keep trying for up to 1 hour; Dex counts the budget, the method does not.
  executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 30_000, totalDurationMs: HOUR_MS },
  executeFailure: ExecuteFailure.proceedTo(new StepRef("ReverseTransfer")),
});

class CheckStock implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "CheckStock"; }
  public getStepOptions(): StepOptions { return stageOptions(); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const units = await wh.getStock(t.source, t.product, context.cancellationSignal);
    if (units < t.quantity) {
      statusAttr.set(context, "refused");
      detailAttr.set(context, `insufficient stock in ${t.source}: ${units} available, ${t.quantity} requested`);
      return gracefulComplete("refused");
    }
    stageAttr.set(context, 1n);
    detailAttr.set(context, "writing dispatch note");
    return goTo(new StepRef("WriteDispatchNote"), t);
  }
}

class WriteDispatchNote implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "WriteDispatchNote"; }
  public getStepOptions(): StepOptions { return stageOptions(); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    await wh.writeNote(t, "dispatch", opRef(t.transferId, STAGES[0]), context.cancellationSignal);
    stageAttr.set(context, 2n);
    detailAttr.set(context, "removing units from source");
    return goTo(new StepRef("RemoveSourceUnits"), t);
  }
}

class RemoveSourceUnits implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "RemoveSourceUnits"; }
  public getStepOptions(): StepOptions { return stageOptions(); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    await wh.removeUnits(t, opRef(t.transferId, STAGES[1]), context.cancellationSignal);
    stageAttr.set(context, 3n);
    detailAttr.set(context, "writing arrival note");
    return goTo(new StepRef("WriteArrivalNote"), t);
  }
}

class WriteArrivalNote implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "WriteArrivalNote"; }
  public getStepOptions(): StepOptions { return stageOptions(); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    await wh.writeNote(t, "arrival", opRef(t.transferId, STAGES[2]), context.cancellationSignal);
    stageAttr.set(context, 4n);
    detailAttr.set(context, "adding units to destination");
    return goTo(new StepRef("AddDestinationUnits"), t);
  }
}

class AddDestinationUnits implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "AddDestinationUnits"; }
  public getStepOptions(): StepOptions { return stageOptions(); }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    await wh.addUnits(t, opRef(t.transferId, STAGES[3]), context.cancellationSignal);
    statusAttr.set(context, "completed");
    detailAttr.set(context, "transfer completed");
    return gracefulComplete("completed");
  }
}

// Reverses every stage that may have been applied (the stage that failed is included, since a
// timeout can come after the change was applied). Reversing a never-applied operation is a no-op,
// and each reversal has a fixed reference so a repeat is never applied twice.
class ReverseTransfer implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "ReverseTransfer"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 300_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: DAY_MS },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("MarkReversalIncomplete")),
    };
  }
  public async execute(context: AsyncContext, t: Transfer): Promise<StepDecision> {
    const attempted = Number(stageAttr.get(context) ?? 0n);
    for (let i = attempted - 1; i >= 0; i--) {
      const stage = STAGES[i];
      await wh.reverse(t, reversalRef(t.transferId, stage), opRef(t.transferId, stage), context.cancellationSignal);
    }
    statusAttr.set(context, "failed");
    detailAttr.set(context, `a stage could not complete within 1 hour; ${attempted} attempted stage(s) reversed`);
    return gracefulComplete("failed");
  }
}

class MarkReversalIncomplete implements Step<Transfer> {
  public readonly inputCodec = transferCodec;
  public getStepType() { return "MarkReversalIncomplete"; }
  public execute(context: Context, _t: Transfer): StepDecision {
    statusAttr.set(context, "failed");
    detailAttr.set(context, "FAILED and reversal did not finish within 1 day; manual reconciliation required");
    return gracefulComplete("failed-reversal-incomplete");
  }
}

export class WarehouseTransferFlow implements Flow<Transfer> {
  private readonly steps = [new CheckStock(), new WriteDispatchNote(), new RemoveSourceUnits(), new WriteArrivalNote(),
    new AddDestinationUnits(), new ReverseTransfer(), new MarkReversalIncomplete()] as const;
  public getFlowType() { return "WarehouseTransferFlow"; }
  public getSteps(): StepList<Transfer> {
    const [first, ...rest] = this.steps;
    return StepList.startStep(first).otherSteps(...rest);
  }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [statusAttr, detailAttr, stageAttr] }; }
}

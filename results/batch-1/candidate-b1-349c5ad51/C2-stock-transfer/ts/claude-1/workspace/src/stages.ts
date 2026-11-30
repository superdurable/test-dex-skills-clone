import type { Transfer } from "./transfer-flow.ts";
import type { WarehouseService } from "./warehouse-service.ts";

/** 1 dispatch note, 2 remove from source, 3 arrival note, 4 add to destination. */
export const STAGE_COUNT = 4;

// References are derived only from the Flow ID (= transfer ID) and the stage, so every retry,
// including a retry after a timeout that already applied the change, repeats the same operation.
export const forwardReference = (flowId: string, stage: number): string => `${flowId}:stage-${stage}`;
export const reverseReference = (flowId: string, stage: number): string => `${flowId}:stage-${stage}:reverse`;

export type StageOutcome = "applied" | "rejected";

export async function applyStage(
  service: WarehouseService, stage: number, t: Transfer, flowId: string, signal?: AbortSignal,
): Promise<StageOutcome> {
  const reference = forwardReference(flowId, stage);
  const source = { warehouseId: t.sourceWarehouseId, productId: t.productId, quantity: t.quantity };
  const destination = { ...source, warehouseId: t.destinationWarehouseId };
  switch (stage) {
    case 1:
      await service.writeLedgerNote(reference, { transferId: t.transferId, kind: "dispatch", ...source, text: t.note }, signal);
      return "applied";
    case 2:
      return (await service.removeUnits(reference, source, signal)) === "applied" ? "applied" : "rejected";
    case 3:
      await service.writeLedgerNote(reference, { transferId: t.transferId, kind: "arrival", ...destination, text: t.note }, signal);
      return "applied";
    case 4:
      return (await service.addUnits(reference, destination, signal)) === "applied" ? "applied" : "rejected";
    default:
      throw new RangeError(`unknown stage ${stage}`);
  }
}

export async function reverseStage(
  service: WarehouseService, stage: number, t: Transfer, flowId: string, signal?: AbortSignal,
): Promise<void> {
  const reference = reverseReference(flowId, stage);
  const source = { warehouseId: t.sourceWarehouseId, productId: t.productId, quantity: t.quantity };
  const destination = { ...source, warehouseId: t.destinationWarehouseId };
  switch (stage) {
    case 1:
      return service.writeLedgerNote(reference, { transferId: t.transferId, kind: "dispatch-reversal", ...source, text: t.note }, signal);
    case 2:
      return expectApplied(await service.addUnits(reference, source, signal), stage);
    case 3:
      return service.writeLedgerNote(reference, { transferId: t.transferId, kind: "arrival-reversal", ...destination, text: t.note }, signal);
    case 4:
      return expectApplied(await service.removeUnits(reference, destination, signal), stage);
    default:
      throw new RangeError(`unknown stage ${stage}`);
  }
}

// A refused reversal is not a final answer (stock may return), so throw and let the retry policy retry.
function expectApplied(outcome: string, stage: number): void {
  if (outcome !== "applied") throw new Error(`reversal of stage ${stage} refused: ${outcome}`);
}

import { jsonCodec } from "@superdurable/dex";

import type { Transfer } from "./warehouse-transfer-flow.js";

export class InvalidTransferError extends Error {}

export function parseTransfer(value: unknown): Transfer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidTransferError("Expected a JSON object");
  }

  const fields = value as Record<string, unknown>;
  function requiredText(key: string): string {
    const field = fields[key];
    if (typeof field !== "string" || !field.trim()) {
      throw new InvalidTransferError(`${key} must be a nonempty string`);
    }
    return field;
  }

  const sourceWarehouse = requiredText("sourceWarehouse");
  const destinationWarehouse = requiredText("destinationWarehouse");
  if (sourceWarehouse === destinationWarehouse) {
    throw new InvalidTransferError("Source and destination warehouses must differ");
  }
  const { quantity, note } = fields;
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new InvalidTransferError("quantity must be a positive safe integer");
  }
  if (note !== undefined && typeof note !== "string") {
    throw new InvalidTransferError("note must be a string");
  }

  return { sourceWarehouse, destinationWarehouse, product: requiredText("product"), quantity, note };
}

export const transferCodec = jsonCodec<Transfer>({ typeName: "Transfer", decode: parseTransfer });

export const warehouseStages = ["dispatch_note", "remove_stock", "arrival_note", "add_stock"] as const;
export type WarehouseStage = typeof warehouseStages[number];
type ForwardStage = "check_stock" | WarehouseStage;

export type TransferProgress =
  | { status: "in_progress"; stage: ForwardStage }
  | { status: "in_progress"; stage: "rollback"; failedStage: WarehouseStage }
  | { status: "completed" }
  | { status: "refused"; reason: "insufficient_stock"; availableUnits: number }
  | { status: "failed"; failedStage: "check_stock"; rollback: "not_needed" }
  | { status: "failed"; failedStage: WarehouseStage; rollback: "complete" }
  | {
      status: "failed";
      failedStage: WarehouseStage;
      rollback: "incomplete";
      referencesToVerify: string[];
    };

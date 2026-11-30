import { jsonCodec } from "@superdurable/dex";

export interface Transfer {
  transferId: string;
  sourceWarehouse: string;
  destinationWarehouse: string;
  product: string;
  quantity: number;
  note?: string;
}

export const mutationStages = ["dispatch_note", "remove_stock", "arrival_note", "add_stock"] as const;
export type MutationStage = (typeof mutationStages)[number];
export type TransferStage = "check_stock" | MutationStage;

export type TransferState =
  | { status: "in_progress"; stage: TransferStage }
  | { status: "in_progress"; stage: "reversing"; failedStage: MutationStage }
  | { status: "completed" }
  | { status: "refused"; reason: "insufficient_stock"; availableUnits: number }
  | { status: "failed"; failedStage: TransferStage; reversal: "not_needed" | "completed" | "unconfirmed" };

export const initialState: TransferState = { status: "in_progress", stage: "check_stock" };

export function validTransferId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
}

export class InvalidTransfer extends Error {}

export function parseTransfer(value: unknown): Transfer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidTransfer("Expected a transfer object.");
  }
  const { transferId, sourceWarehouse, destinationWarehouse, product, quantity, note } =
    value as Record<string, unknown>;

  if (typeof transferId !== "string" || !validTransferId(transferId)) {
    throw new InvalidTransfer("Invalid transfer ID.");
  }
  if (typeof sourceWarehouse !== "string" || !sourceWarehouse.trim() ||
      typeof destinationWarehouse !== "string" || !destinationWarehouse.trim() ||
      typeof product !== "string" || !product.trim()) {
    throw new InvalidTransfer("Source warehouse, destination warehouse, and product are required.");
  }
  if (sourceWarehouse === destinationWarehouse) {
    throw new InvalidTransfer("Choose two different warehouses.");
  }
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new InvalidTransfer("Quantity must be a positive safe integer.");
  }
  if (note !== undefined && typeof note !== "string") {
    throw new InvalidTransfer("The optional note must be a string.");
  }
  return { transferId, sourceWarehouse, destinationWarehouse, product, quantity, note };
}

export const transferCodec = jsonCodec<Transfer>({ typeName: "Transfer", decode: parseTransfer });

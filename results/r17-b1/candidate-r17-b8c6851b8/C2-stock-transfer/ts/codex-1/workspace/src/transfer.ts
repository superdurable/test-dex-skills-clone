import { jsonCodec } from "@superdurable/dex";

export interface Transfer {
  sourceWarehouse: string;
  destinationWarehouse: string;
  product: string;
  quantity: number;
  note?: string;
}

export function parseTransfer(value: unknown): Transfer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected a transfer object");
  }
  const { sourceWarehouse, destinationWarehouse, product, quantity, note } =
    value as Partial<Transfer>;
  if (
    typeof sourceWarehouse !== "string" || !sourceWarehouse.trim() ||
    typeof destinationWarehouse !== "string" || !destinationWarehouse.trim() ||
    typeof product !== "string" || !product.trim() ||
    typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0 ||
    (note !== undefined && typeof note !== "string")
  ) {
    throw new TypeError("Provide sourceWarehouse, destinationWarehouse, product, a positive integer quantity, and an optional text note");
  }
  if (sourceWarehouse === destinationWarehouse) {
    throw new TypeError("Source and destination warehouses must differ");
  }
  return { sourceWarehouse, destinationWarehouse, product, quantity, ...(note === undefined ? {} : { note }) };
}

export const transferCodec = jsonCodec({ typeName: "Transfer", decode: parseTransfer });

export const stages = ["dispatch", "remove", "arrival", "add"] as const;
export type Stage = (typeof stages)[number];

import { jsonCodec } from "@superdurable/dex";
import type { Reading } from "./meter-flow.js";

export function parseReading(value: unknown): Reading {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Expected a reading object");
  }
  const { meter_id, sequence, volume_liters } = value as Record<string, unknown>;
  if (typeof meter_id !== "string" || meter_id.trim() === "") {
    throw new TypeError("meter_id must be a nonempty string");
  }
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence)) {
    throw new TypeError("sequence must be a safe integer");
  }
  if (typeof volume_liters !== "number" || !Number.isFinite(volume_liters)) {
    throw new TypeError("volume_liters must be a finite number");
  }
  return { meter_id, sequence, volume_liters };
}

export const readingCodec = jsonCodec<Reading>({
  typeName: "Reading",
  decode: parseReading,
});

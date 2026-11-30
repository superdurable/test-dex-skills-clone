import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";
import type { Reading } from "./meter-flow.js";

export function validMeterId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 256;
}

export function parseReading(value: unknown): Reading {
  const reading = value as Partial<Reading> | null;
  if (!reading || !validMeterId(reading.meter_id)
    || typeof reading.sequence !== "number" || !Number.isSafeInteger(reading.sequence)
    || typeof reading.volume_liters !== "number" || !Number.isFinite(reading.volume_liters)) {
    throw new TypeError("Expected meter_id, integer sequence, and numeric volume_liters");
  }
  return {
    meter_id: reading.meter_id,
    sequence: reading.sequence,
    volume_liters: reading.volume_liters,
  };
}

export const readingCodec = jsonCodec<Reading>({ typeName: "Reading", decode: parseReading });

export function meterFlowId(meterId: string): string {
  return "water-meter-" + createHash("sha256").update(JSON.stringify(meterId)).digest("hex");
}

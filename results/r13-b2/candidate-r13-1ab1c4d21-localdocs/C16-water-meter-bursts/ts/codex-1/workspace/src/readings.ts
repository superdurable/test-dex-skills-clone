import { createHash } from "node:crypto";
import type { Reading } from "./meter-flow.js";

export class InvalidReadingError extends Error {}

export function meterId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidReadingError("meter_id must be a nonempty string");
  }
  return value;
}

export function parseReading(value: unknown): Reading {
  if (typeof value !== "object" || value === null) {
    throw new InvalidReadingError("A reading must be a JSON object");
  }
  const { meter_id, sequence, volume_liters } = value as Record<string, unknown>;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence)) {
    throw new InvalidReadingError("sequence must be a safe integer");
  }
  if (typeof volume_liters !== "number" || !Number.isFinite(volume_liters)) {
    throw new InvalidReadingError("volume_liters must be a finite number");
  }
  return { meter_id: meterId(meter_id), sequence, volume_liters };
}

export function meterFlowId(id: string): string {
  return "water-meter-" + createHash("sha256").update(JSON.stringify(id)).digest("hex");
}

export interface MeterProgress {
  readonly done: number;
  readonly last_sequence: number | null;
}

export interface Acceptance {
  readonly flow_id: string;
  readonly run_id: string;
}

export const emptyProgress: MeterProgress = { done: 0, last_sequence: null };

export class ReadingServices {
  private readonly base: string;

  public constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP base URL");
    }
    this.base = url.href.replace(/\/+$/, "");
  }

  public addConsumption(reading: Reading, cancellationSignal: AbortSignal): Promise<void> {
    return this.post("/consumption/readings", {
      ...reading,
      reference: JSON.stringify([reading.meter_id, reading.sequence]),
    }, cancellationSignal);
  }

  public checkForLeak(reading: Reading, cancellationSignal: AbortSignal): Promise<void> {
    return this.post("/leak-detection/checks", reading, cancellationSignal);
  }

  private async post(path: string, body: Reading & { reference?: string }, cancellationSignal: AbortSignal): Promise<void> {
    const response = await fetch(this.base + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(5_000)]),
    });
    // Finish reading the response before advancing the durable process.
    await response.arrayBuffer();
    if (response.status !== 200) {
      throw new Error(`${path} returned HTTP ${response.status}`);
    }
  }
}

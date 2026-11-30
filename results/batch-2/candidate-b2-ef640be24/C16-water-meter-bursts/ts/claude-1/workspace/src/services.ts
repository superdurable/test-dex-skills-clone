// Stand-ins for the two external services. They return fixed results and call nothing.

import type { MeterReading } from "./meter-flow.ts";

export interface ConsumptionService {
  /** The service ignores a repeat of the same reference, so this call is safe to retry. */
  addConsumption(reference: string, volume: number, signal: AbortSignal): Promise<{ readonly recorded: boolean }>;
}

export interface LeakService {
  checkForLeak(reference: string, volume: number, signal: AbortSignal): Promise<{ readonly leakSuspected: boolean }>;
}

export const fixedConsumptionService: ConsumptionService = {
  addConsumption: async () => ({ recorded: true }),
};

export const fixedLeakService: LeakService = {
  checkForLeak: async () => ({ leakSuspected: false }),
};

/** The consumption service identifies a reading by meter ID and sequence number. */
export function readingReference(reading: Pick<MeterReading, "meterId" | "sequence">): string {
  return `${reading.meterId}:${reading.sequence}`;
}

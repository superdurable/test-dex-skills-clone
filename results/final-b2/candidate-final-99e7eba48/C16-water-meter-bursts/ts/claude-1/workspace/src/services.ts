// Stand-ins for the two external services. They return fixed results.
import type { Reading } from "./meter-readings-flow.ts";

/** Consumption service: the reference (meter ID + sequence) makes repeats harmless. */
export interface Services {
  addConsumption(reference: string, reading: Reading): Promise<void>;
  checkLeak(reading: Reading): Promise<{ readonly leak: boolean }>;
}

export const fixedServices: Services = {
  async addConsumption(_reference, _reading) {
    return;
  },
  async checkLeak(_reading) {
    return { leak: false };
  },
};

export const readingReference = (reading: Reading): string => `${reading.meterId}:${reading.sequence}`;

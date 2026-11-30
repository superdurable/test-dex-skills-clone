/** Fake consumption and leak services with fixed results. */

import type { MeterReading } from "./meter-reading-flow.js";

export interface LeakCheckResult {
  readonly leakSuspected: boolean;
}

export class FakeConsumptionService {
  private readonly appliedReferences = new Set<string>();

  /** Adds a reading to the household record; a repeated reference is ignored. */
  public addToConsumptionRecord(reading: MeterReading, reference: string): void {
    if (this.appliedReferences.has(reference)) {
      return;
    }
    this.appliedReferences.add(reference);
    console.log(`consumption record of ${reading.meterId} += ${reading.volumeLiters} L (${reference})`);
  }
}

export class FakeLeakDetectionService {
  /** Checks one reading for a leak; it never finds one. */
  public checkForLeak(reading: MeterReading): LeakCheckResult {
    console.log(`leak check of ${reading.meterId} sequence ${reading.sequence}: no leak`);
    return { leakSuspected: false };
  }
}

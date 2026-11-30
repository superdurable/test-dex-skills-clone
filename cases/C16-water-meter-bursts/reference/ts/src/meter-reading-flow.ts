/** MeterReadingFlow: one short run per meter that handles its readings in arrival order. */

import {
  Attribute,
  Channel,
  StepList,
  StepMovement,
  Wait,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  jsonCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import type { FakeConsumptionService, FakeLeakDetectionService } from "./meter-services.js";

/** One reading from the meter gateway. */
export interface MeterReading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volumeLiters: number;
}

/** Start input: the reading that started the run, or none when the Step waits for the Channel. */
export interface PendingMeterReading {
  readonly startReading?: MeterReading;
}

const meterReadingCodec = jsonCodec<MeterReading>({ typeName: "MeterReading" });

// Only ApplyMeterReading consumes this Channel, so readings are handled in publish order.
export const meterReadings = new Channel("meterReadings", meterReadingCodec);
export const readingsDone = new Attribute("readings-done", doubleCodec);

// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Add one reading to the consumption record, check it for leaks, and complete once no reading waits."
class ApplyMeterReading implements Step<PendingMeterReading> {
  public readonly inputCodec = jsonCodec<PendingMeterReading>({ typeName: "PendingMeterReading" });

  public constructor(
    private readonly consumption: FakeConsumptionService,
    private readonly leaks: FakeLeakDetectionService,
  ) {}

  public getStepType(): string {
    return "ApplyMeterReading";
  }

  public waitFor(_context: Context, input: PendingMeterReading): Wait {
    if (input.startReading !== undefined) {
      return Wait.skipImmediately();
    }
    return Wait.until(meterReadings.forOne());
  }

  public execute(context: Context, input: PendingMeterReading): StepDecision {
    const reading = input.startReading ?? meterReadings.results(context)[0];
    if (reading === undefined) {
      throw new Error("no meter reading was consumed");
    }
    // The reference makes a resent or retried reading harmless.
    this.consumption.addToConsumptionRecord(reading, `${reading.meterId}-${reading.sequence}`);
    this.leaks.checkForLeak(reading);
    readingsDone.set(context, (readingsDone.get(context) ?? 0) + 1);
    return forceCompleteIfChannelsEmpty(null, StepMovement.of(ApplyMeterReading, {}), meterReadings);
  }
}

export class MeterReadingFlow implements Flow<PendingMeterReading> {
  private readonly applyMeterReading: ApplyMeterReading;

  public constructor(consumption: FakeConsumptionService, leaks: FakeLeakDetectionService) {
    this.applyMeterReading = new ApplyMeterReading(consumption, leaks);
  }

  public getFlowType(): string {
    return "MeterReadingFlow";
  }

  public getSteps(): StepList<PendingMeterReading> {
    return StepList.startStep(this.applyMeterReading);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { channels: [meterReadings], attributes: [readingsDone] };
  }

  /** Validates a reading and queues it; the Step does all the work. */
  @rpc({ inputCodec: meterReadingCodec })
  public submitMeterReading(context: Context, reading: MeterReading): void {
    if (reading.meterId.trim() === "" || !Number.isInteger(reading.sequence) || reading.volumeLiters < 0) {
      throw new Error(`invalid meter reading ${JSON.stringify(reading)}`);
    }
    meterReadings.publish(context, reading);
  }
}

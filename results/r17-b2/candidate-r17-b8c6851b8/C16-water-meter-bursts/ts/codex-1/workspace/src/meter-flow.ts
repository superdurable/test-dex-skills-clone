import {
  Attribute, AttributeMap, Channel, ExecuteFailure, StepList, StepMovement, Wait,
  booleanCodec, doubleCodec, forceCompleteIfChannelsEmpty, goTo, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { readingCodec } from "./reading.js";
import type { WaterServices } from "./services.js";

export interface Reading {
  readonly meter_id: string;
  readonly sequence: number;
  readonly volume_liters: number;
}

export const completedReadings = new Attribute("completed-readings", doubleCodec);
export const admittedSequences = new AttributeMap("admitted-sequences", booleanCodec);
const admissionLock = new Attribute("admission-lock", booleanCodec);
const readings = new Channel("readings", readingCodec);

// dex:group group-id:consumption group-label:"Record consumption"
// dex:explanation text:"Add the reading to the household record using a stable reference."
class RecordConsumption implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  constructor(private readonly services: WaterServices) {}

  public getStepType(): string {
    return "RecordConsumption";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      // Preserve the head of the queue through outages that outlast a retry window.
      executeFailure: ExecuteFailure.proceedTo(RetryConsumption),
    };
  }

  public async execute(context: Context, reading: Reading): Promise<StepDecision> {
    await this.services.addConsumption(reading, context.cancellationSignal);
    return goTo(CheckForLeak, reading);
  }
}

// dex:group group-id:leak group-label:"Check for a leak"
// dex:explanation text:"Check the reading, commit progress, and close the run once the queue drains."
class CheckForLeak implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  constructor(private readonly services: WaterServices) {}

  public getStepType(): string {
    return "CheckForLeak";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      executeFailure: ExecuteFailure.proceedTo(RetryLeakCheck),
    };
  }

  public async execute(context: Context, reading: Reading): Promise<StepDecision> {
    await this.services.checkForLeak(reading, context.cancellationSignal);
    const completed = completedReadings.get(context) + 1;
    completedReadings.set(context, completed);
    return forceCompleteIfChannelsEmpty(
      { completed },
      StepMovement.of(TakeReading, undefined),
      readings,
    );
  }
}

// dex:group group-id:queue group-label:"Take the next reading"
// dex:explanation text:"Take the oldest queued reading and send it for processing."
class TakeReading implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TakeReading";
  }

  public getStepOptions(): StepOptions {
    return { waitForFailure: "proceed" };
  }

  public waitFor(): Wait {
    return Wait.until(readings.forOne());
  }

  public execute(context: Context): StepDecision {
    const [reading] = readings.results(context);
    if (!reading) {
      // A WaitFor that exhausted retries proceeds without a consumed reading.
      return goTo(TakeReading, undefined);
    }
    return goTo(RecordConsumption, reading);
  }
}

// dex:group group-id:consumption group-label:"Record consumption"
// dex:explanation text:"Resume consumption retries for the same reading after the retry window expires."
class RetryConsumption implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public getStepType(): string {
    return "RetryConsumption";
  }

  public execute(_context: Context, reading: Reading): StepDecision {
    return goTo(RecordConsumption, reading);
  }
}

// dex:group group-id:leak group-label:"Check for a leak"
// dex:explanation text:"Resume leak-check retries for the same reading after the retry window expires."
class RetryLeakCheck implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public getStepType(): string {
    return "RetryLeakCheck";
  }

  public execute(_context: Context, reading: Reading): StepDecision {
    return goTo(CheckForLeak, reading);
  }
}

export class MeterReadingsFlow implements Flow<Reading> {
  private readonly recordConsumption: RecordConsumption;
  private readonly checkForLeak: CheckForLeak;
  private readonly takeReading = new TakeReading();
  private readonly retryConsumption = new RetryConsumption();
  private readonly retryLeakCheck = new RetryLeakCheck();

  constructor(services: WaterServices) {
    this.recordConsumption = new RecordConsumption(services);
    this.checkForLeak = new CheckForLeak(services);
  }

  public getFlowType(): string {
    return "MeterReadingsFlow";
  }

  public getSteps(): StepList<Reading> {
    return StepList.startStep(this.recordConsumption).otherSteps(
      this.checkForLeak, this.takeReading, this.retryConsumption, this.retryLeakCheck,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [completedReadings, admittedSequences, admissionLock], channels: [readings] };
  }

  @rpc({ inputCodec: readingCodec, lockAttributes: [admissionLock.lock()] })
  public enqueueReading(context: Context, reading: Reading): void {
    const sequence = String(reading.sequence);
    if (admittedSequences.get(context, sequence)) {
      return;
    }
    admittedSequences.set(context, sequence, true);
    readings.publish(context, reading);
  }
}

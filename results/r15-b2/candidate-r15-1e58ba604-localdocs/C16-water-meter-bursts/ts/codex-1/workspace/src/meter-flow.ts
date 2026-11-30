import {
  Attribute, AttributeMap, booleanCodec, Channel, ExecuteFailure,
  forceCompleteIfChannelsEmpty, goTo, jsonCodec, rpc,
  StepList, StepMovement, Timer, voidCodec, Wait,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { meterFlowId, readingCodec } from "./reading.js";
import type { MeterServices } from "./services.js";

export interface Reading {
  readonly meter_id: string;
  readonly sequence: number;
  readonly volume_liters: number;
}

interface Progress {
  readonly completed: number;
  readonly lastCompletedSequence?: number;
}

export const progress = new Attribute("reading-progress", jsonCodec<Progress>());
export const admitted = new AttributeMap("admitted-sequences", booleanCodec);
const pending = new Channel("readings", readingCodec);

// dex:group group-id:process group-label:"Process readings"
// dex:explanation text:"Send the reading that opened this run to the consumption service."
class BeginMeterRun implements Step<Reading> {
  readonly inputCodec = readingCodec;

  getStepType(): string {
    return "BeginMeterRun";
  }

  execute(_context: Context, reading: Reading): StepDecision {
    return goTo(RecordConsumption, reading);
  }
}

// dex:group group-id:process group-label:"Process readings"
// dex:explanation text:"Take the next reading from the FIFO Channel."
class TakeReading implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "TakeReading";
  }

  waitFor(): Wait {
    return Wait.until(pending.forOne());
  }

  execute(context: Context): StepDecision {
    const [reading] = pending.results(context);
    if (!reading) throw new Error("No reading was delivered");
    return goTo(RecordConsumption, reading);
  }
}

// dex:group group-id:process group-label:"Process readings"
// dex:explanation text:"Record this reading using the meter and sequence number as its idempotency reference."
class RecordConsumption implements Step<Reading> {
  readonly inputCodec = readingCodec;

  constructor(private readonly services: MeterServices) {}

  getStepType(): string {
    return "RecordConsumption";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeFailure: ExecuteFailure.proceedTo(RetryConsumption),
    };
  }

  async execute(context: Context, reading: Reading): Promise<StepDecision> {
    await this.services.recordConsumption(reading, context.cancellationSignal);
    return goTo(CheckForLeak, reading);
  }
}

// dex:group group-id:process group-label:"Process readings"
// dex:explanation text:"Check the recorded reading for leaks, count it as complete, and close when nothing remains queued."
class CheckForLeak implements Step<Reading> {
  readonly inputCodec = readingCodec;

  constructor(private readonly services: MeterServices) {}

  getStepType(): string {
    return "CheckForLeak";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeFailure: ExecuteFailure.proceedTo(RetryLeakCheck),
    };
  }

  async execute(context: Context, reading: Reading): Promise<StepDecision> {
    await this.services.checkForLeak(reading, context.cancellationSignal);
    progress.set(context, {
      completed: (progress.get(context)?.completed ?? 0) + 1,
      lastCompletedSequence: reading.sequence,
    });
    return forceCompleteIfChannelsEmpty(undefined, StepMovement.of(TakeReading, undefined), pending);
  }
}

// dex:group group-id:retry group-label:"Retry service calls"
// dex:explanation text:"Keep the reading and retry recording it after a durable delay."
class RetryConsumption implements Step<Reading> {
  readonly inputCodec = readingCodec;

  getStepType(): string {
    return "RetryConsumption";
  }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  execute(_context: Context, reading: Reading): StepDecision {
    return goTo(RecordConsumption, reading);
  }
}

// dex:group group-id:retry group-label:"Retry service calls"
// dex:explanation text:"Keep the reading and retry its leak check after a durable delay."
class RetryLeakCheck implements Step<Reading> {
  readonly inputCodec = readingCodec;

  getStepType(): string {
    return "RetryLeakCheck";
  }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  execute(_context: Context, reading: Reading): StepDecision {
    return goTo(CheckForLeak, reading);
  }
}

export class WaterMeterReadings implements Flow<Reading> {
  private readonly beginMeterRun = new BeginMeterRun();
  private readonly takeReading = new TakeReading();
  private readonly recordConsumption: RecordConsumption;
  private readonly checkForLeak: CheckForLeak;
  private readonly retryConsumption = new RetryConsumption();
  private readonly retryLeakCheck = new RetryLeakCheck();

  constructor(services: MeterServices) {
    this.recordConsumption = new RecordConsumption(services);
    this.checkForLeak = new CheckForLeak(services);
  }

  getFlowType(): string {
    return "WaterMeterReadings";
  }

  getSteps(): StepList<Reading> {
    return StepList.startStep(this.beginMeterRun).otherSteps(
      this.takeReading, this.recordConsumption, this.checkForLeak,
      this.retryConsumption, this.retryLeakCheck,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress, admitted], channels: [pending] };
  }

  @rpc({ inputCodec: readingCodec, isTransactional: true })
  submitReading(context: Context, reading: Reading): void {
    if (context.flowId !== meterFlowId(reading.meter_id)) {
      throw new Error("Reading belongs to a different meter");
    }
    const sequence = String(reading.sequence);
    if (admitted.get(context, sequence)) return;

    admitted.set(context, sequence, true);
    pending.publish(context, reading);
  }
}

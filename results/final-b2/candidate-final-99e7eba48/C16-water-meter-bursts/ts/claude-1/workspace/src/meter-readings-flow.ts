import {
  Attribute, AttributeMap, Channel, ExecuteFailure, InitialAttribute, StepList, StepMovement, StepRef, voidCodec, Wait,
  forceCompleteIfChannelsEmpty, goTo, int64Codec, jsonCodec, stringCodec, declareRPCMethod,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { readingReference, type Services } from "./services.ts";

export interface Reading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volume: number;
}

export const readingCodec = jsonCodec<Reading>({
  typeName: "Reading",
  decode: (value) => {
    const r = value as Partial<Reading>;
    if (typeof r.meterId !== "string" || typeof r.sequence !== "number" || typeof r.volume !== "number") {
      throw new TypeError("invalid Reading");
    }
    return { meterId: r.meterId, sequence: r.sequence, volume: r.volume };
  },
});

export type Admission = "accepted" | "duplicate";
export interface MeterProgress {
  readonly received: number;
  readonly handled: number;
  readonly failed: number;
}

// One Flow run = one burst of one meter. Flow ID = meter ID, so one meter is one ordered queue.
export const receivedCount = new Attribute("received-count", int64Codec);
export const handledCount = new Attribute("handled-count", int64Codec);
export const failedCount = new Attribute("failed-count", int64Codec);
// Sequence numbers accepted in this run (duplicate filter). Lives only as long as the run.
export const acceptedSequences = new AttributeMap("accepted-sequences", stringCodec);
export const pendingReadings = new Channel("pending-readings", readingCodec);

export const meterFlowId = (meterId: string): string => `meter-${meterId}`;

const serviceCallOptions = (): StepOptions => ({
  executeMethodTimeoutMs: 30_000,
  executeRetry: { maximumAttempts: 8, totalDurationMs: 8 * 30_000 + 120_000 },
  executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordFailedReading")),
});

const burstSummary = (context: Context) => ({
  received: Number(receivedCount.get(context)),
  handled: Number(handledCount.get(context)),
  failed: Number(failedCount.get(context)),
});

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Add the reading to the household consumption record."
class AddConsumption implements Step<Reading> {
  public readonly inputCodec = readingCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "AddConsumption"; }
  public getStepOptions(): StepOptions { return serviceCallOptions(); }
  public async execute(_context: AsyncContext, reading: Reading): Promise<StepDecision> {
    await this.services.addConsumption(readingReference(reading), reading);
    return goTo(new StepRef("CheckLeak"), reading);
  }
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Check the meter's consumption for a leak and count the reading as done."
class CheckLeak implements Step<Reading> {
  public readonly inputCodec = readingCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "CheckLeak"; }
  public getStepOptions(): StepOptions { return serviceCallOptions(); }
  public async execute(context: AsyncContext, reading: Reading): Promise<StepDecision> {
    await this.services.checkLeak(reading);
    handledCount.set(context, handledCount.get(context) + 1n);
    // Closes the run atomically only if no reading is queued; otherwise takes the next one.
    return forceCompleteIfChannelsEmpty(burstSummary(context), StepMovement.of(new StepRef("TakeNextReading"), undefined), pendingReadings);
  }
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Count a reading whose service calls kept failing and move on to the next one."
class RecordFailedReading implements Step<Reading> {
  public readonly inputCodec = readingCodec;
  public getStepType(): string { return "RecordFailedReading"; }
  public execute(context: Context, _reading: Reading): StepDecision {
    failedCount.set(context, failedCount.get(context) + 1n);
    return forceCompleteIfChannelsEmpty(burstSummary(context), StepMovement.of(new StepRef("TakeNextReading"), undefined), pendingReadings);
  }
}

// dex:group group-id:queue group-label:"Take next reading"
// dex:explanation text:"Wait for the next queued reading of this meter, in arrival order."
class TakeNextReading implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "TakeNextReading"; }
  public waitFor(_context: Context): Wait { return Wait.allOf(pendingReadings.forOne()); }
  public execute(context: Context): StepDecision {
    const [reading] = pendingReadings.results(context);
    return goTo(new StepRef("AddConsumption"), reading!);
  }
}

export class MeterReadingsFlow implements Flow<Reading> {
  private readonly addConsumption: AddConsumption;
  private readonly checkLeak: CheckLeak;
  private readonly recordFailedReading = new RecordFailedReading();
  private readonly takeNextReading = new TakeNextReading();

  public constructor(services: Services) {
    this.addConsumption = new AddConsumption(services);
    this.checkLeak = new CheckLeak(services);
  }

  public getFlowType(): string { return "MeterReadingsFlow"; }

  public getSteps(): StepList<Reading> {
    return StepList.startStep(this.addConsumption).otherSteps(this.checkLeak, this.recordFailedReading, this.takeNextReading);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [receivedCount, handledCount, failedCount, acceptedSequences], channels: [pendingReadings] };
  }

  /** Attributes a start must carry: the first reading is already accepted and counted. */
  public static initialAttributes(first: Reading) {
    return [
      InitialAttribute.of(receivedCount, 1n),
      InitialAttribute.of(handledCount, 0n),
      InitialAttribute.of(failedCount, 0n),
      InitialAttribute.mapValue(acceptedSequences, String(first.sequence), "1"),
    ];
  }

  /** Queues a reading for an open run. Locks the counter and the one sequence entry it touches. */
  public acceptReading(context: Context, reading: Reading): RPCResult<Admission> {
    const key = String(reading.sequence);
    if (acceptedSequences.get(context, key) !== undefined) {
      return { output: "duplicate" };
    }
    acceptedSequences.set(context, key, "1");
    receivedCount.set(context, receivedCount.get(context) + 1n);
    pendingReadings.publish(context, reading);
    return { output: "accepted" };
  }

  public getMeterProgress(context: Context): RPCResult<MeterProgress> {
    return {
      output: {
        received: Number(receivedCount.get(context)),
        handled: Number(handledCount.get(context)),
        failed: Number(failedCount.get(context)),
      },
    };
  }
}

declareRPCMethod(MeterReadingsFlow, "acceptReading", {
  inputCodec: readingCodec,
  lockAttributes: [receivedCount.lock()],
});
declareRPCMethod(MeterReadingsFlow, "getMeterProgress", {
  outputCodec: jsonCodec<MeterProgress>(),
});
import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  StepMovement,
  Timer,
  Wait,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  rpc,
  voidCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import {
  emptyProgress,
  parseReading,
  type Acceptance,
  type MeterProgress,
  type ReadingServices,
} from "./readings.js";

export interface Reading {
  readonly meter_id: string;
  readonly sequence: number;
  readonly volume_liters: number;
}

const readingCodec = jsonCodec<Reading>({ typeName: "Reading", decode: parseReading });
const inbox = new Channel("readings", readingCodec);
export const firstSequence = new Attribute("firstSequence", doubleCodec);
export const progress = new Attribute("progress", jsonCodec<MeterProgress>({ typeName: "MeterProgress" }));

// dex:group group-id:reading group-label:"Process readings"
// dex:explanation text:"Take the oldest queued reading."
class TakeReading implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TakeReading";
  }

  public waitFor(): Wait {
    return Wait.until(inbox.forOne());
  }

  public execute(context: Context): StepDecision {
    const [reading] = inbox.results(context);
    if (!reading) throw new Error("Expected a queued reading");
    return goTo(AddConsumption, reading);
  }
}

// dex:group group-id:reading group-label:"Process readings"
// dex:explanation text:"Add this reading to the household consumption record."
class AddConsumption implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public constructor(private readonly services: ReadingServices) {}

  public getStepType(): string {
    return "AddConsumption";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      executeFailure: ExecuteFailure.proceedTo(RetryConsumption),
    };
  }

  public async execute(context: AsyncContext, reading: Reading): Promise<StepDecision> {
    await this.services.addConsumption(reading, context.cancellationSignal);
    return goTo(CheckForLeak, reading);
  }
}

// dex:group group-id:reading group-label:"Process readings"
// dex:explanation text:"Check this reading for a leak, record progress, and close the run when the queue drains."
class CheckForLeak implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public constructor(private readonly services: ReadingServices) {}

  public getStepType(): string {
    return "CheckForLeak";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      executeFailure: ExecuteFailure.proceedTo(RetryLeakCheck),
    };
  }

  public async execute(context: AsyncContext, reading: Reading): Promise<StepDecision> {
    await this.services.checkForLeak(reading, context.cancellationSignal);
    const done = (progress.get(context) ?? emptyProgress).done + 1;
    const snapshot = { done, last_sequence: reading.sequence };
    progress.set(context, snapshot);
    return forceCompleteIfChannelsEmpty(snapshot, StepMovement.of(TakeReading, undefined), inbox);
  }
}

// dex:group group-id:reading group-label:"Process readings"
// dex:explanation text:"Wait before resuming consumption after the Step retry window is exhausted."
class RetryConsumption implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public getStepType(): string {
    return "RetryConsumption";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  public execute(_context: Context, reading: Reading): StepDecision {
    return goTo(AddConsumption, reading);
  }
}

// dex:group group-id:reading group-label:"Process readings"
// dex:explanation text:"Wait before resuming leak detection after the Step retry window is exhausted."
class RetryLeakCheck implements Step<Reading> {
  public readonly inputCodec = readingCodec;

  public getStepType(): string {
    return "RetryLeakCheck";
  }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  public execute(_context: Context, reading: Reading): StepDecision {
    return goTo(CheckForLeak, reading);
  }
}

export class MeterReadingsFlow implements Flow<Reading> {
  private readonly addConsumption: AddConsumption;
  private readonly checkForLeak: CheckForLeak;

  public constructor(services: ReadingServices) {
    this.addConsumption = new AddConsumption(services);
    this.checkForLeak = new CheckForLeak(services);
  }

  public getFlowType(): string {
    return "MeterReadingsFlow";
  }

  public getSteps(): StepList<Reading> {
    return StepList.startStep(this.addConsumption).otherSteps(
      this.checkForLeak,
      new TakeReading(),
      new RetryConsumption(),
      new RetryLeakCheck(),
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [firstSequence, progress], channels: [inbox] };
  }

  @rpc({ inputCodec: readingCodec, isTransactional: true })
  public enqueueReading(context: Context, reading: Reading): RPCResult<Acceptance> {
    if (reading.sequence !== firstSequence.get(context)) {
      inbox.publish(context, reading);
    }
    return { output: { flow_id: context.flowId, run_id: context.runId } };
  }
}

import {
  Attribute, Channel, StepList, StepMovement, Wait, doubleCodec, forceCompleteIfChannelsEmpty, goTo, jsonCodec,
  rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import type { Reading, Services } from "./services.js";

/** Flow ID of the one Flow that handles a meter's readings while it has any. */
export const meterFlowId = (meterId: string): string => `meter-${meterId}`;

function toReading(value: unknown): Reading {
  const r = value as Partial<Reading> | null;
  if (!r || typeof r.meterId !== "string" || r.meterId === "" || !Number.isInteger(r.sequence) ||
      typeof r.volumeLiters !== "number" || !Number.isFinite(r.volumeLiters)) {
    throw new TypeError("invalid Reading");
  }
  return { meterId: r.meterId, sequence: r.sequence as number, volumeLiters: r.volumeLiters };
}
const readingCodec = jsonCodec<Reading>({ typeName: "Reading", decode: (value) => toReading(value) });

/** Start input and Step input: the reading to handle, or none to take the next one from the Channel. */
export interface Work {
  readonly reading?: Reading;
}
const workCodec = jsonCodec<Work>({
  typeName: "Work",
  decode: (value) => {
    const w = value as { reading?: unknown } | null;
    return w?.reading === undefined || w.reading === null ? {} : { reading: toReading(w.reading) };
  },
});

export interface Progress {
  readonly done: number;
  readonly pending: number;
  readonly lastSequence: number;
  readonly leaksSuspected: number;
}

const readings = new Channel("readings", readingCodec);
const doneCount = new Attribute("done-count", doubleCodec);
const leakCount = new Attribute("leaks-suspected", doubleCodec);
const lastSequence = new Attribute("last-sequence", doubleCodec);
const recentSequences = new Attribute("recent-sequences", jsonCodec<number[]>());
const RECENT_LIMIT = 200;

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Takes the next reading in arrival order and adds it to the household's consumption record."
class AddToConsumption implements Step<Work> {
  public readonly inputCodec = workCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "AddToConsumption";
  }

  public waitFor(_context: Context, work: Work): Wait {
    return work.reading ? Wait.skipImmediately() : Wait.until(readings.forOne());
  }

  public async execute(context: AsyncContext, work: Work): Promise<StepDecision> {
    const reading = work.reading ?? readings.results(context)[0];
    if (reading === undefined) {
      throw new Error("no reading to handle");
    }
    // The consumption service ignores a repeat of the same reference, so a retry is safe.
    await this.services.addConsumption(reading, context.cancellationSignal);
    return goTo(CheckForLeak, reading);
  }
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Checks the reading for a leak, counts it as done, then takes the next reading or finishes."
class CheckForLeak implements Step<Reading> {
  public readonly inputCodec = readingCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "CheckForLeak";
  }

  public async execute(context: AsyncContext, reading: Reading): Promise<StepDecision> {
    const leak = await this.services.checkLeak(reading, context.cancellationSignal);
    const recent = recentSequences.get(context) ?? [];
    // A gateway resend of an already handled reading is not counted again.
    if (!recent.includes(reading.sequence)) {
      recentSequences.set(context, [...recent, reading.sequence].slice(-RECENT_LIMIT));
      doneCount.set(context, (doneCount.get(context) ?? 0) + 1);
      lastSequence.set(context, reading.sequence);
      if (leak) {
        leakCount.set(context, (leakCount.get(context) ?? 0) + 1);
      }
    }
    // Atomic: completes only if no reading is pending or in flight; otherwise handle the next one.
    return forceCompleteIfChannelsEmpty(doneCount.get(context), StepMovement.of(AddToConsumption, {} as Work), readings);
  }
}

export class MeterReadingFlow implements Flow<Work> {
  private readonly add: AddToConsumption;
  private readonly leak: CheckForLeak;

  public constructor(services: Services) {
    this.leak = new CheckForLeak(services);
    this.add = new AddToConsumption(services);
  }

  public getFlowType(): string {
    return "MeterReadingFlow";
  }

  public getSteps(): StepList<Work> {
    return StepList.startStep(this.add).otherSteps(this.leak);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [doneCount, leakCount, lastSequence, recentSequences], channels: [readings] };
  }

  /** Queues a reading behind the ones already accepted. Writes no Attribute, so it never conflicts. */
  @rpc({ inputCodec: readingCodec })
  public addReading(context: Context, reading: Reading): void {
    readings.publish(context, reading);
  }

  @rpc({ outputCodec: jsonCodec<Progress>(), loadChannels: [readings] })
  public getProgress(context: Context): RPCResult<Progress> {
    return {
      output: {
        done: doneCount.get(context) ?? 0,
        pending: readings.pendingMessages(context).length,
        lastSequence: lastSequence.get(context) ?? 0,
        leaksSuspected: leakCount.get(context) ?? 0,
      },
    };
  }
}

export const progressAttributes = { doneCount, leakCount, lastSequence };

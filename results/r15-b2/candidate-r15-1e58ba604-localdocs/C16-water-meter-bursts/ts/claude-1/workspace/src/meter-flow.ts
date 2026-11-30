import {
  Attribute, Channel, StepList, StepMovement, Wait, doubleCodec, forceCompleteIfChannelsEmpty, jsonCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, rpc,
} from "@superdurable/dex";
import type { Reading, Services } from "./services.js";

/** Step input: the reading that started the run, or empty when the Step takes the next queued reading. */
export interface Work {
  readonly reading?: Reading;
}

function parseReading(value: unknown): Reading {
    const r = value as Partial<Reading>;
    if (typeof r.meterId !== "string" || r.meterId === "" || !Number.isInteger(r.sequence) ||
        typeof r.volumeLiters !== "number" || !Number.isFinite(r.volumeLiters)) {
      throw new TypeError("invalid Reading");
    }
    return { meterId: r.meterId, sequence: r.sequence as number, volumeLiters: r.volumeLiters };
}
const readingCodec = jsonCodec<Reading>({ typeName: "Reading", decode: parseReading });
const workCodec = jsonCodec<Work>({
  typeName: "Work",
  decode: (value) => {
    const w = value as Work;
    return w?.reading === undefined ? {} : { reading: parseReading(w.reading) };
  },
});
const numbersCodec = jsonCodec<number[]>({ typeName: "SequenceList", decode: (v) => v as number[] });

/** Readings waiting for the single consuming Step, in arrival order. */
export const queue = new Channel("reading-queue", readingCodec);
/** Readings of this burst that are fully handled (added to consumption and leak-checked). */
export const handledCount = new Attribute("handled-count", doubleCodec);
/** Readings of this burst for which a leak was suspected. */
export const leakCount = new Attribute("leak-count", doubleCodec);
/** Recent sequence numbers handled in this run, to skip resends of the same reading. */
export const recentSequences = new Attribute("recent-sequences", numbersCodec);

const RECENT_LIMIT = 500;

export interface Progress {
  readonly handled: number;
  readonly leaksSuspected: number;
  readonly waiting: number;
}
const progressCodec = jsonCodec<Progress>({ typeName: "Progress", decode: (v) => v as Progress });

class HandleReading implements Step<Work> {
  public readonly inputCodec = workCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "HandleReading";
  }

  public waitFor(_context: Context, work: Work): Wait {
    return work.reading !== undefined ? Wait.skipImmediately() : Wait.until(queue.forOne());
  }

  public async execute(context: AsyncContext, work: Work): Promise<StepDecision> {
    return this.run(context, work);
  }
  private async run(context: AsyncContext, work: Work): Promise<StepDecision> {
    const reading = work.reading ?? queue.results(context)[0];
    if (reading !== undefined) {
      const recent = recentSequences.get(context) ?? [];
      if (!recent.includes(reading.sequence)) {
        // Both calls are safe to repeat: consumption dedups by reference; the leak check is a read.
        await this.services.addToConsumption(reading, context.cancellationSignal);
        const leak = await this.services.checkLeak(reading, context.cancellationSignal);
        handledCount.set(context, (handledCount.get(context) ?? 0) + 1);
        if (leak) leakCount.set(context, (leakCount.get(context) ?? 0) + 1);
        recentSequences.set(context, [...recent, reading.sequence].slice(-RECENT_LIMIT));
      }
    }
    // Atomic close: ends the run only if no reading is pending, so nothing stays open for a quiet meter.
    return forceCompleteIfChannelsEmpty("idle", StepMovement.of(this, {}), queue);
  }
}

export class MeterReadingsFlow implements Flow<Work> {
  private readonly handleReading: HandleReading;
  public constructor(services: Services) {
    this.handleReading = new HandleReading(services);
  }
  public getFlowType(): string {
    return "MeterReadingsFlow";
  }
  public getSteps(): StepList<Work> {
    return StepList.startStep(this.handleReading);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [handledCount, leakCount, recentSequences], channels: [queue] };
  }

  /** Accepts one reading while the run is active; it only appends, so concurrent callers never conflict. */
  @rpc({ inputCodec: readingCodec })
  public submitReading(context: Context, reading: Reading): void {
    queue.publish(context, reading);
  }

  /** Read-only progress for operators. */
  @rpc({ outputCodec: progressCodec, loadChannels: [queue] })
  public describeProgress(context: Context): RPCResult<Progress> {
    return {
      output: {
        handled: handledCount.get(context) ?? 0,
        leaksSuspected: leakCount.get(context) ?? 0,
        waiting: queue.pendingMessages(context).length,
      },
    };
  }
}

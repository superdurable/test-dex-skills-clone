import {
  Attribute, Channel, doubleCodec, forceCompleteIfChannelsEmpty, jsonCodec,
  rpc, Step, StepList, StepMovement, Wait, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export interface Reading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volumeLiters: number;
}

export const readingCodec = jsonCodec<Reading>({
  typeName: "Reading",
  decode: (v) => {
    const r = v as Partial<Reading>;
    if (typeof r?.meterId !== "string" || !Number.isInteger(r.sequence) || typeof r.volumeLiters !== "number") {
      throw new TypeError("invalid Reading");
    }
    return { meterId: r.meterId, sequence: r.sequence as number, volumeLiters: r.volumeLiters };
  },
});
// A Step input that is null means "take the next reading from the queue".
const maybeReadingCodec = jsonCodec<Reading | null>({
  typeName: "MaybeReading",
  decode: (v) => v as Reading | null,
});
const sequencesCodec = jsonCodec<number[]>({ typeName: "Sequences", decode: (v) => v as number[] });

/** Readings accepted by this run, in arrival order, used to drop repeats from the gateway. */
export const received = new Attribute("received-sequences", sequencesCodec);
/** Readings of this run that are fully handled (consumption added and leak checked). */
export const handled = new Attribute("handled-count", doubleCodec);
export const lastLeakSuspected = new Attribute("last-leak-suspected", stringCodec);
export const queue = new Channel("pending-readings", readingCodec);

export interface MeterProgress {
  readonly received: number;
  readonly handled: number;
  readonly lastLeakSuspected?: string;
}

async function post(path: string, body: unknown, signal: AbortSignal): Promise<any> {
  const base = process.env.DEX_TEST_SERVICES_URL;
  if (!base) throw new Error("DEX_TEST_SERVICES_URL is not set");
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (!res.ok) throw new Error(`${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

class HandleReading implements Step<Reading | null> {
  public readonly inputCodec = maybeReadingCodec;
  public getStepType(): string { return "HandleReading"; }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000 };
  }

  public waitFor(_c: Context, reading: Reading | null): Wait {
    return reading ? Wait.skipImmediately() : Wait.until(queue.forOne());
  }

  public async execute(context: AsyncContext, input: Reading | null): Promise<StepDecision> {
    const reading = input ?? queue.results(context)[0];
    if (!reading) throw new Error("no reading to handle");
    // Both calls are safe to repeat: consumption dedupes by reference, the leak check is a pure check.
    await post("/consumption/readings", {
      reference: `${reading.meterId}:${reading.sequence}`,
      meter_id: reading.meterId,
      sequence: reading.sequence,
      volume_liters: reading.volumeLiters,
    }, context.cancellationSignal);
    const leak = await post("/leak-detection/checks", {
      meter_id: reading.meterId, sequence: reading.sequence, volume_liters: reading.volumeLiters,
    }, context.cancellationSignal);
    handled.set(context, handled.get(context) + 1);
    lastLeakSuspected.set(context, `${reading.sequence}:${leak.leak_suspected}`);
    // Close only if nothing is queued (atomic); otherwise handle the next reading.
    return forceCompleteIfChannelsEmpty("idle", StepMovement.of(HandleReading, null), queue);
  }
}

/** One short-lived Flow per meter run: the Flow ID is the meter ID. */
export class MeterReadingsFlow implements Flow<Reading> {
  private readonly handleReading = new HandleReading();
  public getFlowType(): string { return "MeterReadingsFlow"; }
  public getSteps(): StepList<Reading> {
    return StepList.startStep(this.handleReading as unknown as Step<Reading>);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [received, handled, lastLeakSuspected], channels: [queue] };
  }

  /** Accepts a reading while the run is active. Returns "duplicate" for a repeat. */
  @rpc({ inputCodec: readingCodec, outputCodec: stringCodec, lockAttributes: [received.lock()] })
  public submitReading(context: Context, reading: Reading): RPCResult<string> {
    const seen = received.get(context) ?? [];
    if (seen.includes(reading.sequence)) return { output: "duplicate" };
    queue.publish(context, reading);
    received.set(context, [...seen, reading.sequence]);
    return { output: "accepted" };
  }

  @rpc({ outputCodec: jsonCodec<MeterProgress>({ typeName: "MeterProgress", decode: (v) => v as MeterProgress }) })
  public getProgress(context: Context): RPCResult<MeterProgress> {
    return {
      output: {
        received: (received.get(context) ?? []).length,
        handled: handled.get(context),
        lastLeakSuspected: lastLeakSuspected.get(context),
      },
    };
  }
}

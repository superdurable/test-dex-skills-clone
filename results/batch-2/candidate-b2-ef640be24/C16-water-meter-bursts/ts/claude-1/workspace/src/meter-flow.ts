import {
  Action,
  Attribute,
  AttributeMatch,
  Channel,
  ExecuteFailure,
  Wait,
  StepList,
  StepMovement,
  forceCompleteIfChannelsEmpty,
  goTo,
  int64Codec,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  whenAttributeMatches,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { readingReference, type ConsumptionService, type LeakService } from "./services.ts";

export interface MeterReading {
  readonly meterId: string;
  readonly sequence: number;
  readonly volume: number;
}

/** Result of one Flow run: how many readings it handled before the meter went quiet. */
export interface MeterRunSummary {
  readonly handledReadings: number;
}

export interface MeterProgress {
  readonly status: string;
  readonly handledReadings: number;
  readonly waitingReadings: number;
}

/** Input of the first Step. The start request carries the first reading; a loop back carries none. */
export interface ReceiveInput {
  readonly reading?: MeterReading;
}

function parseReading(value: unknown): MeterReading {
  const candidate = value as Partial<MeterReading> | null;
  if (
    typeof candidate?.meterId !== "string" ||
    candidate.meterId === "" ||
    typeof candidate.sequence !== "number" ||
    !Number.isSafeInteger(candidate.sequence) ||
    typeof candidate.volume !== "number" ||
    !Number.isFinite(candidate.volume)
  ) {
    throw new TypeError("invalid MeterReading");
  }
  return { meterId: candidate.meterId, sequence: candidate.sequence, volume: candidate.volume };
}

const readingCodec = jsonCodec<MeterReading>({ typeName: "MeterReading", decode: parseReading });

const receiveInputCodec = jsonCodec<ReceiveInput>({
  typeName: "ReceiveInput",
  decode: (value) => {
    const reading = (value as { reading?: unknown } | null)?.reading;
    return reading === undefined || reading === null ? {} : { reading: parseReading(reading) };
  },
});

/** Readings of this meter, in arrival order. */
const incomingReadings = new Channel("incoming-readings", readingCodec);
/** Operator decisions for a reading that could not be handled. */
const recoveryCommands = new Channel("recovery-commands", stringCodec);
/** Number of readings of this run that are fully handled. Written only by CheckForLeak. */
const handledReadings = new Attribute("handled-readings", int64Codec);
/** `handling` while a reading is being worked on, `blocked` while an operator must decide. */
const meterStatus = new Attribute("meter-status", stringCodec);

function requireBlocked(context: Context): void {
  if (meterStatus.get(context) !== "blocked") {
    throw new Error("no reading is blocked");
  }
}

const SERVICE_CALL_TIMEOUT_MS = 10_000;
const SERVICE_RETRY = { maximumAttempts: 5, totalDurationMs: 60_000 } as const;

// dex:group group-id:handle-reading group-label:"Handle reading"
// dex:explanation text:"Take the next reading of the meter in arrival order, or use the one the run started with."
class ReceiveReading implements Step<ReceiveInput> {
  public readonly inputCodec = receiveInputCodec;

  public getStepType(): string {
    return "ReceiveReading";
  }

  public waitFor(_context: Context, input: ReceiveInput): Wait {
    return input.reading === undefined ? Wait.until(incomingReadings.forOne()) : Wait.skipImmediately();
  }

  public execute(context: Context, input: ReceiveInput): StepDecision {
    const reading = input.reading ?? incomingReadings.results(context)[0];
    if (reading === undefined) {
      throw new Error("no reading to handle");
    }
    meterStatus.set(context, "handling");
    return goTo(AddConsumption, reading);
  }
}

// dex:group group-id:handle-reading group-label:"Handle reading"
// dex:explanation text:"Add the reading to the household's consumption record, referenced by meter ID and sequence number."
class AddConsumption implements Step<MeterReading> {
  public readonly inputCodec = readingCodec;

  public constructor(private readonly consumption: ConsumptionService) {}

  public getStepType(): string {
    return "AddConsumption";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SERVICE_CALL_TIMEOUT_MS + 5_000,
      executeRetry: SERVICE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(HoldFailedReading),
    };
  }

  public async execute(context: AsyncContext, reading: MeterReading): Promise<StepDecision> {
    await this.consumption.addConsumption(
      readingReference(reading),
      reading.volume,
      AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS)]),
    );
    return goTo(CheckForLeak, reading);
  }
}

// dex:group group-id:handle-reading group-label:"Handle reading"
// dex:explanation text:"Check the reading for a leak, count it as done, and finish the run once no reading is waiting."
class CheckForLeak implements Step<MeterReading> {
  public readonly inputCodec = readingCodec;

  public constructor(private readonly leaks: LeakService) {}

  public getStepType(): string {
    return "CheckForLeak";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SERVICE_CALL_TIMEOUT_MS + 5_000,
      executeRetry: SERVICE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(HoldFailedReading),
    };
  }

  public async execute(context: AsyncContext, reading: MeterReading): Promise<StepDecision> {
    await this.leaks.checkForLeak(
      readingReference(reading),
      reading.volume,
      AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS)]),
    );
    const done = handledReadings.get(context) + 1n;
    handledReadings.set(context, done);
    // Completes only if no reading is waiting, checked atomically with the close.
    return forceCompleteIfChannelsEmpty(
      { handledReadings: Number(done) } satisfies MeterRunSummary,
      StepMovement.of(ReceiveReading, {}),
      incomingReadings,
    );
  }
}

// dex:group group-id:handle-reading group-label:"Handle reading"
// dex:explanation text:"Hold the meter's queue on a reading that could not be handled until an operator retries or skips it."
class HoldFailedReading implements Step<MeterReading> {
  public readonly inputCodec = readingCodec;

  public getStepType(): string {
    return "HoldFailedReading";
  }

  public waitFor(context: Context, _reading: MeterReading): Wait {
    meterStatus.set(context, "blocked");
    return Wait.until(recoveryCommands.forOne());
  }

  public execute(context: Context, reading: MeterReading): StepDecision {
    const [command] = recoveryCommands.results(context);
    meterStatus.set(context, "handling");
    if (command === "retry") {
      return goTo(AddConsumption, reading);
    }
    return forceCompleteIfChannelsEmpty(
      { handledReadings: Number(handledReadings.get(context)) } satisfies MeterRunSummary,
      StepMovement.of(ReceiveReading, {}),
      incomingReadings,
    );
  }
}

/** One Flow run handles the readings of one meter; the Flow ID is derived from the meter ID. */
export class MeterFlow implements Flow<ReceiveInput> {
  private readonly receiveReading = new ReceiveReading();
  private readonly addConsumption: AddConsumption;
  private readonly checkForLeak: CheckForLeak;
  private readonly holdFailedReading = new HoldFailedReading();

  public constructor(consumption: ConsumptionService, leaks: LeakService) {
    this.addConsumption = new AddConsumption(consumption);
    this.checkForLeak = new CheckForLeak(leaks);
  }

  public getFlowType(): string {
    return "MeterFlow";
  }

  public getSteps(): StepList<ReceiveInput> {
    return StepList.startStep(this.receiveReading).otherSteps(
      this.addConsumption,
      this.checkForLeak,
      this.holdFailedReading,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [handledReadings, meterStatus], channels: [incomingReadings, recoveryCommands] };
  }

  /** Accepts a reading while the run is open. It only publishes, so concurrent readings never conflict. */
  @rpc({ inputCodec: readingCodec })
  public acceptReading(context: Context, reading: MeterReading): void {
    incomingReadings.publish(context, reading);
  }

  /** Reads progress: readings done in this run and readings still waiting. */
  @rpc({ outputCodec: jsonCodec<MeterProgress>(), loadChannels: [incomingReadings] })
  public getMeterProgress(context: Context): RPCResult<MeterProgress> {
    return {
      output: {
        status: meterStatus.get(context) ?? "handling",
        handledReadings: Number(handledReadings.get(context)),
        waitingReadings: incomingReadings.pendingMessages(context).length,
      },
    };
  }

  // dex:field attribute-key:meter-status value-type:string editable:false description:"Meter status" ui-slot:status
  // dex:field attribute-key:handled-readings value-type:int64 editable:false description:"Readings handled in this run"
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "meter-status": meterStatus.get(context) ?? null,
        "handled-readings": Number(handledReadings.get(context)),
      },
    };
  }

  @rpc({
    inputCodec: voidCodec,
    action: new Action({
      label: "Retry blocked reading",
      requiredPermission: "meter.recover",
      condition: whenAttributeMatches(meterStatus, AttributeMatch.equalTo("blocked")),
    }),
  })
  public retryBlockedReading(context: Context): void {
    requireBlocked(context);
    recoveryCommands.publish(context, "retry");
  }

  @rpc({
    inputCodec: voidCodec,
    action: new Action({
      label: "Skip blocked reading",
      requiredPermission: "meter.recover",
      condition: whenAttributeMatches(meterStatus, AttributeMatch.equalTo("blocked")),
    }),
  })
  public skipBlockedReading(context: Context): void {
    requireBlocked(context);
    recoveryCommands.publish(context, "skip");
  }
}

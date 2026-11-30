import {
  Client, StepList, StepRef, Wait, declareRPCMethod, goTo,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  CHUNK_SIZE, SEGMENT_CAPACITY, acceptedCodec, chunkKey, entryCodec, gymFlowId, incoming, logChunks, logCount, logSealed,
  segmentInputCodec, type LogEntry, type SegmentInput,
} from "./model.js";
import type { GymFlow } from "./gym-flow.js";

export interface LogDeps {
  client(): Client;
  gym(): GymFlow;
}

// dex:group group-id:log group-label:"Check-in log"
// dex:explanation text:"Drains queued check-ins into the segment's numbered 100-entry chunks."
class ApplyCheckIns implements Step<SegmentInput> {
  public readonly inputCodec = segmentInputCodec;
  public getStepType(): string { return "ApplyCheckIns"; }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [logChunks.load("current")] };
  }
  public waitFor(_context: Context, _input: SegmentInput): Wait {
    return Wait.until(incoming.range(1, 500));
  }
  public execute(context: Context, input: SegmentInput): StepDecision {
    let count = logCount.get(context);
    let current: LogEntry[] = [...(logChunks.get(context, "current") ?? [])];
    for (const entry of incoming.results(context)) {
      current.push(entry);
      count += 1;
      if (current.length === CHUNK_SIZE) {
        logChunks.set(context, chunkKey(count / CHUNK_SIZE - 1), current); // immutable archived chunk
        current = [];
      }
    }
    logChunks.set(context, "current", current);
    logCount.set(context, count);
    if (count >= SEGMENT_CAPACITY && !logSealed.get(context)) {
      logSealed.set(context, true);
      return goTo(new StepRef("AnnounceFullSegment"), input);
    }
    return goTo(new StepRef("ApplyCheckIns"), input);
  }
}

// dex:group group-id:log group-label:"Check-in log"
// dex:explanation text:"Asks the gym to open the next log segment; repeating it is harmless."
class AnnounceFullSegment implements Step<SegmentInput> {
  public readonly inputCodec = segmentInputCodec;
  public constructor(private readonly deps: LogDeps) {}
  public getStepType(): string { return "AnnounceFullSegment"; }
  public async execute(context: AsyncContext, input: SegmentInput): Promise<StepDecision> {
    await this.deps.client().invokeRPC(this.deps.gym().requestNextSegment, gymFlowId(input.gymId), input.segment);
    return goTo(new StepRef("ApplyCheckIns"), input);
  }
}

/** One segment of a gym's check-in log: a single applier orders entries, RPC publishers never contend. */
export class CheckInLogFlow implements Flow<SegmentInput> {
  private readonly apply = new ApplyCheckIns();
  private readonly announce: AnnounceFullSegment;
  public constructor(deps: LogDeps) { this.announce = new AnnounceFullSegment(deps); }
  public getFlowType(): string { return "CheckInLogFlow"; }
  public getSteps(): StepList<SegmentInput> { return StepList.startStep(this.apply).otherSteps(this.announce); }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [logCount, logSealed, logChunks], channels: [incoming] };
  }

  /** Lock-free admission: publish only. Refuses once the segment is sealed so the caller moves on. */
  public checkIn(context: Context, entry: LogEntry): RPCResult<{ readonly accepted: boolean }> {
    if (logSealed.get(context)) return { output: { accepted: false } };
    incoming.publish(context, entry);
    return { output: { accepted: true } };
  }
}
declareRPCMethod(CheckInLogFlow, "checkIn", { inputCodec: entryCodec, outputCodec: acceptedCodec });

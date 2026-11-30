import {
  Client, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, StepList, StepRef, StopType, Wait,
  declareRPCMethod, doubleCodec, goTo, gracefulComplete,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  MEMBER_SHARDS, activeSegment, gymCommands, gymInputCodec, gymStatus, segmentFlowId, shardFlowId,
  type GymInput,
} from "./model.js";
import type { MemberShardFlow } from "./member-shard-flow.js";
import type { CheckInLogFlow } from "./check-in-log-flow.js";

export interface GymDeps {
  client(): Client;
  shardFlow(): MemberShardFlow;
  logFlow(): CheckInLogFlow;
}

async function startOwned(deps: GymDeps, context: AsyncContext, kind: "shard" | "log", gymId: string, n: number): Promise<void> {
  // The request id includes the gym run, so retries attach and a re-opened gym gets fresh runs.
  const options = { requestId: `${context.runId}:${kind}:${n}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING };
  if (kind === "shard") await deps.client().startFlow(deps.shardFlow(), shardFlowId(gymId, n), undefined, options);
  else await deps.client().startFlow(deps.logFlow(), segmentFlowId(gymId, n), { gymId, segment: n }, options);
}

async function stopQuietly(client: Client, flowId: string): Promise<void> {
  try {
    await client.stopFlow(flowId, { type: StopType.TERMINATE, reason: "gym left the chain" });
  } catch (error: unknown) {
    if (!(error instanceof FlowNotFoundError) && !(error instanceof FlowNotActiveOrNotFoundError)) throw error;
  }
}

// dex:group group-id:gym group-label:"Gym lifecycle"
// dex:explanation text:"Opens the gym: starts its member shards and first log segment."
class OpenGym implements Step<GymInput> {
  public readonly inputCodec = gymInputCodec;
  public constructor(private readonly deps: GymDeps) {}
  public getStepType(): string { return "OpenGym"; }
  public async execute(context: AsyncContext, input: GymInput): Promise<StepDecision> {
    const starts: Promise<void>[] = [startOwned(this.deps, context, "log", input.gymId, 0)];
    for (let s = 0; s < MEMBER_SHARDS; s++) starts.push(startOwned(this.deps, context, "shard", input.gymId, s));
    await Promise.all(starts);
    activeSegment.set(context, 0);
    gymStatus.set(context, "open");
    return goTo(new StepRef("ServeGym"), input);
  }
}

// dex:group group-id:gym group-label:"Gym lifecycle"
// dex:explanation text:"Waits for a command: open the next log segment, or close the gym."
class ServeGym implements Step<GymInput> {
  public readonly inputCodec = gymInputCodec;
  public constructor(private readonly deps: GymDeps) {}
  public getStepType(): string { return "ServeGym"; }
  public waitFor(_context: Context, _input: GymInput): Wait { return Wait.until(gymCommands.forOne()); }
  public async execute(context: AsyncContext, input: GymInput): Promise<StepDecision> {
    const [command] = gymCommands.results(context);
    if (command?.type === "close") return goTo(new StepRef("CloseGym"), input);
    if (command?.type === "advance" && command.from === activeSegment.get(context)) {
      const next = command.from + 1;
      await startOwned(this.deps, context, "log", input.gymId, next);
      activeSegment.set(context, next);
    }
    return goTo(new StepRef("ServeGym"), input);
  }
}

// dex:group group-id:gym group-label:"Gym lifecycle"
// dex:explanation text:"Closes the gym as a whole: stops every member shard and log segment."
class CloseGym implements Step<GymInput> {
  public readonly inputCodec = gymInputCodec;
  public constructor(private readonly deps: GymDeps) {}
  public getStepType(): string { return "CloseGym"; }
  public async execute(context: AsyncContext, input: GymInput): Promise<StepDecision> {
    const client = this.deps.client();
    const stops: Promise<void>[] = [];
    for (let s = 0; s < MEMBER_SHARDS; s++) stops.push(stopQuietly(client, shardFlowId(input.gymId, s)));
    for (let n = 0; n <= activeSegment.get(context); n++) stops.push(stopQuietly(client, segmentFlowId(input.gymId, n)));
    await Promise.all(stops);
    gymStatus.set(context, "closed");
    return gracefulComplete("closed");
  }
}

/** Root Flow of one gym: owns the lifecycle of its directory shards and log segments. */
export class GymFlow implements Flow<GymInput> {
  private readonly open: OpenGym;
  private readonly serve: ServeGym;
  private readonly close: CloseGym;
  public constructor(deps: GymDeps) {
    this.open = new OpenGym(deps);
    this.serve = new ServeGym(deps);
    this.close = new CloseGym(deps);
  }
  public getFlowType(): string { return "GymFlow"; }
  public getSteps(): StepList<GymInput> { return StepList.startStep(this.open).otherSteps(this.serve, this.close); }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [gymStatus, activeSegment], channels: [gymCommands] }; }

  /** A log segment is full; ask for the next one. Idempotent: stale requests are ignored. */
  public requestNextSegment(context: Context, fromSegment: number): void {
    gymCommands.publish(context, { type: "advance", from: fromSegment });
  }
  public closeGym(context: Context): void {
    gymCommands.publish(context, { type: "close" });
  }
}
declareRPCMethod(GymFlow, "requestNextSegment", { inputCodec: doubleCodec });
declareRPCMethod(GymFlow, "closeGym", {});

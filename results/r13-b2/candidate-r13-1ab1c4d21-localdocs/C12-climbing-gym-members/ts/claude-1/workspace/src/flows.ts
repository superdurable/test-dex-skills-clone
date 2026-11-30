import {
  Attribute, AttributeMap, Channel, Registry, StepList, Wait, StopType,
  doubleCodec, gracefulComplete, goTo, jsonCodec, rpc, stringCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

export { Registry };

// ---------- shared model ----------
export const SHARDS = 16; // persisted layout: do not change for live gyms
export const SEGMENT_SIZE = 5000; // check-ins per log segment Flow (multiple of CHUNK_SIZE)
export const CHUNK_SIZE = 100;
export const PAGE_SIZE = 100;

export interface Member {
  readonly cardNumber: string; // canonical form
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn: string | null; // YYYY-MM-DD
  readonly belayCertified: boolean;
}
export type MemberPatch = Partial<Omit<Member, "cardNumber">>;
export interface CheckIn { readonly seq: number; readonly cardNumber: string; readonly at: string }

/** "  abc-12345" and "ABC-12345" are the same member. */
export function canonicalCard(raw: string): string {
  const c = raw.replace(/\s+/g, "").toUpperCase();
  if (c === "" || c.includes("/")) throw new RangeError(`invalid card number: ${JSON.stringify(raw)}`);
  return c;
}
export function shardOf(card: string): number {
  let h = 2166136261; // FNV-1a, stable
  for (let i = 0; i < card.length; i++) { h ^= card.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h % SHARDS;
}
export const gymFlowId = (gym: string) => `gym.${gym}`;
export const shardFlowId = (gym: string, k: number) => `members.${gym}.${k}`;
export const segmentFlowId = (gym: string, n: number) => `log.${gym}.${n}`;

const memberCodec = jsonCodec<Member>({ typeName: "Member", decode: (v) => v as Member });
const checkInChunkCodec = jsonCodec<CheckIn[]>({ typeName: "CheckInChunk", decode: (v) => v as CheckIn[] });
export interface RegisterInput { readonly member: Member }
export interface UpdateInput { readonly cardNumber: string; readonly patch: MemberPatch }
export interface UpdateOutput { readonly member: Member | null }
export interface AppendInput { readonly cardNumber: string; readonly at: string; readonly expectedLocal: number }
export interface AppendOutput { readonly status: "ok" | "stale" | "full"; readonly seq?: number }
const jc = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (v) => v as T });

// ---------- members: one Flow per (gym, shard); one AttributeMap instance per member ----------
export const members = new AttributeMap("members", memberCodec);

export class MemberShardFlow implements Flow<void> {
  public getFlowType(): string { return "MemberShardFlow"; }
  public getSteps(): StepList<void> { return StepList.empty(); }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [members] }; }

  // Caller supplies lock+load of this member's instance per invocation.
  @rpc({ inputCodec: jc<RegisterInput>("RegisterInput"), outputCodec: stringCodec })
  public registerMember(context: Context, input: RegisterInput): RPCResult<string> {
    const key = input.member.cardNumber;
    if (members.get(context, key) !== undefined) return { output: "exists" };
    members.set(context, key, input.member);
    return { output: "created" };
  }

  @rpc({ inputCodec: jc<UpdateInput>("UpdateInput"), outputCodec: jc<UpdateOutput>("UpdateOutput") })
  public updateMember(context: Context, input: UpdateInput): RPCResult<UpdateOutput> {
    const current = members.get(context, input.cardNumber);
    if (current === undefined) return { output: { member: null } };
    const next: Member = { ...current, ...definedOnly(input.patch), cardNumber: current.cardNumber };
    members.set(context, input.cardNumber, next);
    return { output: { member: next } };
  }
}
function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ---------- check-in log: one Flow per segment of SEGMENT_SIZE entries ----------
export const segCount = new Attribute("seg-count", doubleCodec);
export const segChunks = new AttributeMap("seg-chunks", checkInChunkCodec);

export class LogSegmentFlow implements Flow<void> {
  public getFlowType(): string { return "LogSegmentFlow"; }
  public getSteps(): StepList<void> { return StepList.empty(); }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [segCount, segChunks] }; }

  // Registered lock on the counter serializes appends of this segment; the caller also loads
  // the chunk instance for expectedLocal, and the handler rejects a stale expectation.
  @rpc({
    inputCodec: jc<AppendInput>("AppendInput"), outputCodec: jc<AppendOutput>("AppendOutput"),
    lockAttributes: [segCount.lock()],
  })
  public appendCheckIn(context: Context, input: AppendInput): RPCResult<AppendOutput> {
    const count = segCount.get(context);
    if (count >= SEGMENT_SIZE) return { output: { status: "full" } };
    if (count !== input.expectedLocal) return { output: { status: "stale" } };
    const key = String(Math.floor(count / CHUNK_SIZE));
    const chunk = segChunks.get(context, key) ?? [];
    // seq stored is segment-local; the reader adds the segment offset.
    segChunks.set(context, key, [...chunk, { seq: count, cardNumber: input.cardNumber, at: input.at }]);
    segCount.set(context, count + 1);
    return { output: { status: "ok", seq: count } };
  }
}

// ---------- gym: owns its member shards and log segments ----------
export const gymStatus = new Attribute("gym-status", stringCodec); // "open" | "closed"
export const activeSegment = new Attribute("active-segment", doubleCodec);
const closeRequests = new Channel("close-requests", stringCodec);

export class GymFlow implements Flow<string> {
  private readonly openGym: OpenGym;
  private readonly awaitClose = new AwaitClose();
  private readonly closeGym: CloseGym;

  public constructor(
    clientProvider: () => Client,
    private readonly shardFlow: MemberShardFlow,
    private readonly segmentFlow: LogSegmentFlow,
  ) {
    this.openGym = new OpenGym(clientProvider, shardFlow, segmentFlow);
    this.closeGym = new CloseGym(clientProvider);
  }
  public getFlowType(): string { return "GymFlow"; }
  public getSteps(): StepList<string> {
    return StepList.startStep(this.openGym).otherSteps(this.awaitClose, this.closeGym);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gymStatus, activeSegment], channels: [closeRequests] };
  }

  @rpc({ outputCodec: stringCodec })
  public requestClose(context: Context): RPCResult<string> {
    closeRequests.publish(context, "close");
    return { output: "requested" };
  }

  /** Moves the log to the next segment once `from` is full. Idempotent per `from`. */
  @rpc({ inputCodec: doubleCodec, outputCodec: doubleCodec, lockAttributes: [activeSegment.lock()] })
  public advanceSegment(context: Context, from: number): RPCResult<number> {
    const current = activeSegment.get(context);
    if (current === from) { activeSegment.set(context, from + 1); return { output: from + 1 }; }
    return { output: current };
  }
}

// dex:group group-id:open group-label:"Open gym"
// dex:explanation text:"Starts the gym's member shards and first log segment."
class OpenGym implements Step<string> {
  public readonly inputCodec = stringCodec;
  public constructor(
    private readonly clientProvider: () => Client,
    private readonly shardFlow: MemberShardFlow,
    private readonly segmentFlow: LogSegmentFlow,
  ) {}
  public getStepType(): string { return "OpenGym"; }
  public async execute(context: AsyncContext, gym: string): Promise<StepDecision> {
    const client = this.clientProvider();
    // Request IDs carry the gym run ID: a repeat of this Step is the same start; a re-joined gym is new.
    const opts = (name: string) => ({
      requestId: `open:${context.runId}:${name}`, ignoreAlreadyStarted: true,
      idReusePolicy: "allowIfNotRunning" as const,
    });
    for (let k = 0; k < SHARDS; k++) {
      await client.startFlow(this.shardFlow, shardFlowId(gym, k), undefined, opts(`m${k}`));
    }
    await client.startFlow(this.segmentFlow, segmentFlowId(gym, 0), undefined, opts("s0"));
    activeSegment.set(context, 0);
    gymStatus.set(context, "open");
    return goTo(AwaitClose, gym);
  }
}

// dex:group group-id:run group-label:"Operating"
// dex:explanation text:"Waits until the gym leaves the chain."
class AwaitClose implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitClose"; }
  public waitFor(_context: Context, _gym: string): Wait { return Wait.until(closeRequests.forOne()); }
  public execute(_context: Context, gym: string): StepDecision { return goTo(CloseGym, gym); }
}

// dex:group group-id:close group-label:"Close gym"
// dex:explanation text:"Closes the gym's directory and log as a whole."
class CloseGym implements Step<string> {
  public readonly inputCodec = stringCodec;
  public constructor(private readonly clientProvider: () => Client) {}
  public getStepType(): string { return "CloseGym"; }
  public async execute(context: AsyncContext, gym: string): Promise<StepDecision> {
    const client = this.clientProvider();
    // Mark closed first so readers stop seeing data of a leaving gym (closed runs stay readable).
    gymStatus.set(context, "closed");
    const active = activeSegment.get(context);
    const ids = [
      ...Array.from({ length: SHARDS }, (_, k) => shardFlowId(gym, k)),
      ...Array.from({ length: active + 2 }, (_, n) => segmentFlowId(gym, n)),
    ];
    for (const id of ids) {
      try { await client.stopFlow(id, { type: StopType.CANCEL, reason: "gym left the chain" }); }
      catch (error: unknown) { if (!isGone(error)) throw error; } // never started or already closed
    }
    return gracefulComplete("closed");
  }
}
function isGone(error: unknown): boolean {
  const n = (error as { constructor?: { name?: string } })?.constructor?.name ?? "";
  return n === "FlowNotFoundError" || n === "FlowNotActiveOrNotFoundError" || n === "FlowClosingError";
}

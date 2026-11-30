import {
  Attribute, AttributeMap, StepList, declareRPCMethod, doubleCodec, jsonCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
} from "@superdurable/dex";

// ---------- domain types ----------
export interface Member {
  readonly card: string; // canonical card number
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn: string; // YYYY-MM-DD
  readonly beltCertified: boolean;
}
export interface MemberPatch {
  readonly name?: string;
  readonly tier?: string;
  readonly waiverSignedOn?: string;
  readonly beltCertified?: boolean;
}
export interface CheckIn {
  readonly card: string;
  readonly time: string; // ISO-8601
}

/** Card numbers: case-insensitive, whitespace ignored. */
export function canonicalCard(raw: string): string {
  const card = raw.replace(/\s+/g, "").toUpperCase();
  if (card.length === 0) throw new RangeError("empty card number");
  return card;
}

export const PARTITION_COUNT = 256; // persisted layout: do not change for live gyms
export function partitionOf(card: string): string {
  let h = 0x811c9dc5; // FNV-1a
  for (const byte of Buffer.from(card, "utf8")) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `p${(h % PARTITION_COUNT).toString().padStart(3, "0")}`;
}

export const CHUNK_SIZE = 100; // entries per page
export const CHUNKS_PER_SEGMENT = 100; // 10,000 entries per log segment Flow
export const chunkKey = (index: number): string => `c${index.toString().padStart(4, "0")}`;

// ---------- Gym Flow: the member directory ----------
type Bucket = Record<string, Member>;
export const members = new AttributeMap<Bucket>("members", jsonCodec<Bucket>());
/** Highest log segment opened so far. Written only by advanceLogSegment. */
export const logSegment = new Attribute("log-segment", doubleCodec);

export type RegisterResult =
  | { readonly status: "created" | "exists"; readonly member: Member }
  | { readonly status: "invalid"; readonly reason: string };
export type UpdateResult =
  | { readonly status: "updated"; readonly member: Member }
  | { readonly status: "not-found" }
  | { readonly status: "invalid"; readonly reason: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function validate(m: { name?: string; tier?: string; waiverSignedOn?: string }): string | undefined {
  if (m.name !== undefined && m.name.trim() === "") return "name is empty";
  if (m.tier !== undefined && m.tier.trim() === "") return "tier is empty";
  if (m.waiverSignedOn !== undefined && !DATE.test(m.waiverSignedOn)) return "waiverSignedOn must be YYYY-MM-DD";
  return undefined;
}

export class GymFlow implements Flow<void> {
  public getFlowType(): string { return "GymFlow"; }
  public getSteps(): StepList<void> { return StepList.empty(); }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [members, logSegment] };
  }

  /** Called with lock+load of the member's partition instance (see gym-client). */
  public registerMember(context: Context, input: Member): RPCResult<RegisterResult> {
    const card = canonicalCard(input.card);
    const bad = validate(input);
    if (bad) return { output: { status: "invalid", reason: bad } };
    const partition = partitionOf(card);
    const bucket = { ...(members.get(context, partition) ?? {}) };
    const existing = bucket[card];
    if (existing) return { output: { status: "exists", member: existing } };
    const member: Member = { ...input, card };
    bucket[card] = member;
    members.set(context, partition, bucket);
    return { output: { status: "created", member } };
  }

  public updateMember(context: Context, input: { card: string; patch: MemberPatch }): RPCResult<UpdateResult> {
    const card = canonicalCard(input.card);
    const bad = validate(input.patch);
    if (bad) return { output: { status: "invalid", reason: bad } };
    const partition = partitionOf(card);
    const bucket = { ...(members.get(context, partition) ?? {}) };
    const existing = bucket[card];
    if (!existing) return { output: { status: "not-found" } };
    const member: Member = {
      ...existing,
      ...Object.fromEntries(Object.entries(input.patch).filter(([, v]) => v !== undefined)),
      card,
    };
    bucket[card] = member;
    members.set(context, partition, bucket);
    return { output: { status: "updated", member } };
  }

  /** Raises the open log segment to at least `segment`; fails when the gym has left. */
  public advanceLogSegment(context: Context, segment: number): RPCResult<number> {
    const next = Math.max(logSegment.get(context), segment);
    logSegment.set(context, next);
    return { output: next };
  }
}
declareRPCMethod(GymFlow, "registerMember", { inputCodec: jsonCodec<Member>(), outputCodec: jsonCodec<RegisterResult>() });
declareRPCMethod(GymFlow, "updateMember", {
  inputCodec: jsonCodec<{ card: string; patch: MemberPatch }>(),
  outputCodec: jsonCodec<UpdateResult>(),
});
declareRPCMethod(GymFlow, "advanceLogSegment", {
  inputCodec: doubleCodec,
  outputCodec: doubleCodec,
  lockAttributes: [logSegment.lock()],
  lockWaitMs: 10_000,
});

// ---------- CheckInLogFlow: one bounded segment of the log ----------
type Chunk = CheckIn[];
export const chunks = new AttributeMap<Chunk>("chunks", jsonCodec<Chunk>());
/** Number of full chunks moved out of "current" into immutable chunk instances. */
export const archived = new Attribute("archived", doubleCodec);

export type AppendResult = { readonly status: "added" | "full" };

export class CheckInLogFlow implements Flow<void> {
  public getFlowType(): string { return "CheckInLogFlow"; }
  public getSteps(): StepList<void> { return StepList.empty(); }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [chunks, archived] };
  }

  public appendCheckIn(context: Context, entry: CheckIn): RPCResult<AppendResult> {
    let current = [...(chunks.get(context, "current") ?? [])];
    let count = archived.get(context);
    if (current.length >= CHUNK_SIZE) {
      if (count >= CHUNKS_PER_SEGMENT - 1) return { output: { status: "full" } };
      chunks.set(context, chunkKey(count), current); // archive: immutable from now on
      count += 1;
      archived.set(context, count);
      current = [];
    }
    current.push(entry);
    chunks.set(context, "current", current);
    return { output: { status: "added" } };
  }
}
declareRPCMethod(CheckInLogFlow, "appendCheckIn", {
  inputCodec: jsonCodec<CheckIn>(),
  outputCodec: jsonCodec<AppendResult>(),
  lockAttributes: [chunks.lock("current"), archived.lock()],
  lockWaitMs: 10_000,
  loadAttributeMapInstances: [chunks.load("current")],
});

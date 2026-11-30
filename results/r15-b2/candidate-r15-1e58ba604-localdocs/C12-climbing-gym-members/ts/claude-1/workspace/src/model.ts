import { Attribute, AttributeMap, Channel, doubleCodec, booleanCodec, jsonCodec, stringCodec } from "@superdurable/dex";

export const MEMBER_SHARDS = 16; // fixed layout: changing it moves cards to other shards
export const CHUNK_SIZE = 100; // entries per log chunk == page size
export const PAGE_SIZE = 100;
export const SEGMENT_CAPACITY = Number(process.env.GYM_SEGMENT_CAPACITY ?? 200_000); // soft limit of check-ins per log segment Flow (env override for tests)

export interface Member {
  readonly cardNumber: string; // normalized
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn: string | null; // YYYY-MM-DD
  readonly beltCertified: boolean;
}
export interface MemberPatch {
  readonly name?: string;
  readonly tier?: string;
  readonly waiverSignedOn?: string | null;
  readonly beltCertified?: boolean;
}
/** [normalized card number, check-in time in epoch ms] */
export type LogEntry = readonly [string, number];

export type GymCommand = { readonly type: "advance"; readonly from: number } | { readonly type: "close" };
export interface GymInput { readonly gymId: string }
export interface SegmentInput { readonly gymId: string; readonly segment: number }

/** Card numbers: letter case and any whitespace do not matter. */
export function normalizeCard(raw: string): string {
  const card = String(raw).replace(/\s+/g, "").toUpperCase();
  if (card === "") throw new TypeError("card number is empty");
  return card;
}
export function normalizeGymId(raw: string): string {
  const id = String(raw).trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(id)) throw new TypeError("gym id must match [a-z0-9_-]+");
  return id;
}
/** FNV-1a, a stable hash: part of the persisted layout. */
export function shardOf(card: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(card, "utf8")) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % MEMBER_SHARDS;
}
export const gymFlowId = (gym: string) => `gym.${gym}`;
export const shardFlowId = (gym: string, shard: number) => `gym.${gym}.members.${shard}`;
export const segmentFlowId = (gym: string, segment: number) => `gym.${gym}.log.${segment}`;
export const chunkKey = (n: number) => String(n).padStart(10, "0");

export function validDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new TypeError("waiverSignedOn must be YYYY-MM-DD");
  }
  return value;
}

export const memberCodec = jsonCodec<Member>();
export const memberResultCodec = jsonCodec<{ readonly status: "ok" | "exists" | "not-found"; readonly member?: Member }>();
export const updateInputCodec = jsonCodec<{ readonly cardNumber: string; readonly patch: MemberPatch }>();
export const entryCodec = jsonCodec<LogEntry>();
export const entriesCodec = jsonCodec<LogEntry[]>();
export const acceptedCodec = jsonCodec<{ readonly accepted: boolean }>();
export const commandCodec = jsonCodec<GymCommand>();
export const gymInputCodec = jsonCodec<GymInput>();
export const segmentInputCodec = jsonCodec<SegmentInput>();

// member shard state
export const members = new AttributeMap("members", memberCodec);
// log segment state
export const logCount = new Attribute("log-count", doubleCodec);
export const logSealed = new Attribute("log-sealed", booleanCodec);
export const logChunks = new AttributeMap("log-chunks", entriesCodec);
export const incoming = new Channel("incoming-check-ins", entryCodec);
// gym state
export const gymStatus = new Attribute("gym-status", stringCodec);
export const activeSegment = new Attribute("active-segment", doubleCodec);
export const gymCommands = new Channel("gym-commands", commandCodec);

// Pure domain helpers: card canonicalization, bucket choice, validation, paging tokens.

export interface Member {
  readonly cardNumber: string; // canonical form
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn: string; // YYYY-MM-DD
  readonly beltCertified: boolean;
}

export interface MemberChanges {
  readonly name?: string;
  readonly tier?: string;
  readonly waiverSignedOn?: string;
  readonly beltCertified?: boolean;
}

export type MemberBucket = Readonly<Record<string, Member>>;

export interface CheckIn {
  readonly cardNumber: string; // canonical form
  readonly checkedInAt: string; // ISO timestamp supplied by the front desk
}

export interface CheckInChunk {
  readonly entries: readonly CheckIn[]; // oldest first
}

export interface LogState {
  readonly nextSequence: number;
  readonly archivedChunks: number; // chunks archived as tokens 0..archivedChunks-1
}

export const PARTITION_COUNT = 1024; // persisted layout: do not change for an open gym
export const CHECK_IN_PAGE_SIZE = 100;
export const CURRENT_CHUNK = "current";

/** Trim, drop every whitespace character, uppercase. Throws on empty. */
export function canonicalCardNumber(raw: string): string {
  if (typeof raw !== "string") throw new TypeError("card number must be a string");
  const canonical = raw.replace(/\s+/g, "").toUpperCase();
  if (canonical.length === 0) throw new TypeError("card number is empty");
  return canonical;
}

/** FNV-1a 32-bit over UTF-8 bytes of the canonical card number. */
export function memberBucket(canonicalCard: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(canonicalCard, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `partition-${String(hash % PARTITION_COUNT).padStart(4, "0")}`;
}

export function archiveToken(index: number): string {
  return String(index).padStart(12, "0");
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
}

/** Returns an error message, or undefined when the fields that are present are valid. */
export function validateMemberFields(fields: MemberChanges): string | undefined {
  if (fields.name !== undefined && (typeof fields.name !== "string" || fields.name.trim() === "")) return "name must not be empty";
  if (fields.tier !== undefined && (typeof fields.tier !== "string" || fields.tier.trim() === "")) return "tier must not be empty";
  if (fields.waiverSignedOn !== undefined && !isIsoDate(fields.waiverSignedOn)) return "waiverSignedOn must be YYYY-MM-DD";
  if (fields.beltCertified !== undefined && typeof fields.beltCertified !== "boolean") return "beltCertified must be boolean";
  return undefined;
}

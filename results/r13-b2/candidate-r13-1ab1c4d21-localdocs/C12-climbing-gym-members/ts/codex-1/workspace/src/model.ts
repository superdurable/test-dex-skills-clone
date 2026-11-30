export interface MemberDetails {
  readonly name: string;
  readonly membershipTier: string;
  readonly waiverSignedOn: string;
  readonly belayCertified: boolean;
}

export interface Member extends MemberDetails {
  readonly cardNumber: string;
}

export type MemberPatch = Partial<MemberDetails>;

export interface CheckIn {
  readonly cardNumber: string;
  readonly checkedInAt: string;
}

export interface CheckInPage {
  readonly entries: readonly CheckIn[];
  readonly cursor: string;
  readonly nextCursor: string | null;
}

export function normalizeCardNumber(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Card number must be a string");
  const compact = value.replace(/\s/gu, "");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(compact)) {
    throw new TypeError("Card number must contain 1–64 ASCII letters, digits, or hyphens");
  }
  return compact.toUpperCase();
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function textField(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed) > maxBytes) {
    throw new TypeError(`${field} must contain 1–${maxBytes} UTF-8 bytes`);
  }
  return trimmed;
}

function waiverDate(value: unknown): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value) {
      return value;
    }
  }
  throw new TypeError("waiverSignedOn must be a valid YYYY-MM-DD date");
}

function certification(value: unknown): boolean {
  if (typeof value !== "boolean") throw new TypeError("belayCertified must be a boolean");
  return value;
}

export function validateMember(value: unknown): Member {
  const input = record(value);
  return {
    cardNumber: normalizeCardNumber(input.cardNumber),
    name: textField(input.name, "name", 256),
    membershipTier: textField(input.membershipTier, "membershipTier", 64),
    waiverSignedOn: waiverDate(input.waiverSignedOn),
    belayCertified: certification(input.belayCertified),
  };
}

export function validatePatch(value: unknown): MemberPatch {
  const entries = Object.entries(record(value));
  if (entries.length === 0) throw new TypeError("Provide at least one member field to update");
  const patch: { -readonly [K in keyof MemberDetails]?: MemberDetails[K] } = {};
  for (const [key, field] of entries) {
    switch (key) {
      case "name": patch.name = textField(field, key, 256); break;
      case "membershipTier": patch.membershipTier = textField(field, key, 64); break;
      case "waiverSignedOn": patch.waiverSignedOn = waiverDate(field); break;
      case "belayCertified": patch.belayCertified = certification(field); break;
      default: throw new TypeError(`Unknown or immutable member field: ${key}`);
    }
  }
  return patch;
}

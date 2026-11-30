export interface MemberDetails {
  readonly name: string;
  readonly membershipTier: string;
  readonly waiverSignedOn: string;
  readonly belayCertified: boolean;
}

export interface Registration extends MemberDetails {
  readonly cardNumber: string;
}

export interface Member extends Registration {
  readonly version: number;
}

export interface MemberUpdate {
  readonly cardNumber: string;
  readonly expectedVersion: number;
  readonly patch: Partial<MemberDetails>;
}

export type RegistrationResult =
  | { kind: "registered"; member: Member }
  | { kind: "alreadyRegistered"; member: Member }
  | { kind: "busy" };

export type UpdateResult =
  | { kind: "updated"; member: Member }
  | { kind: "versionConflict"; current: Member }
  | { kind: "memberNotFound" }
  | { kind: "busy" };

export interface CheckIn {
  readonly sequence: number;
  readonly cardNumber: string;
  readonly checkedInAt: string;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected an object");
  }
  return value as Record<string, unknown>;
}

function boundedText(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes) {
    throw new TypeError(`${field} must be nonempty text of up to ${maxBytes} UTF-8 bytes`);
  }
  return value.trim();
}

export function normalizeCard(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("Card number must be text");
  }
  const card = value.replace(/\s/gu, "").toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{0,63}$/.test(card)) {
    throw new TypeError("Card number must contain 1–64 ASCII letters, digits, or hyphens and start with a letter or digit");
  }
  return card;
}

function waiverDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("Waiver date must use YYYY-MM-DD");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TypeError("Waiver date must be a valid calendar date");
  }
  return value;
}

const memberFields = {
  name: (value: unknown) => boundedText(value, "Name", 160),
  membershipTier: (value: unknown) => boundedText(value, "Membership tier", 64),
  waiverSignedOn: waiverDate,
  belayCertified: (value: unknown) => {
    if (typeof value !== "boolean") {
      throw new TypeError("Belay certification must be a boolean");
    }
    return value;
  },
};

export function parseRegistration(value: unknown): Registration {
  const input = object(value);
  return {
    cardNumber: normalizeCard(input.cardNumber),
    name: memberFields.name(input.name),
    membershipTier: memberFields.membershipTier(input.membershipTier),
    waiverSignedOn: memberFields.waiverSignedOn(input.waiverSignedOn),
    belayCertified: memberFields.belayCertified(input.belayCertified),
  };
}

export function parseMemberUpdate(value: unknown): MemberUpdate {
  const input = object(value);
  const { expectedVersion } = input;
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError("Expected member version must be a positive integer");
  }
  const changes = Object.entries(object(input.patch));
  if (changes.length === 0) {
    throw new TypeError("Supply at least one member field to update");
  }
  const patch = Object.fromEntries(changes.map(([key, fieldValue]) => {
    if (!Object.hasOwn(memberFields, key)) {
      throw new TypeError(`Unknown editable member field: ${key}`);
    }
    return [key, memberFields[key as keyof MemberDetails](fieldValue)];
  }));
  return { cardNumber: normalizeCard(input.cardNumber), expectedVersion, patch };
}

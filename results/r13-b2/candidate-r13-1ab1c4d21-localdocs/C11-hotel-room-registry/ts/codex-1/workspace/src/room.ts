import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

const statuses = ["clean_and_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof statuses)[number];

export interface RoomId {
  hotel_code: string;
  room_number: string;
}

export interface RoomDetails {
  status: RoomStatus;
  rate_class: string;
  housekeeping_notes: string;
  last_cleaned_at: string | null;
}

export type Registration = RoomId & RoomDetails;

export interface KeyCardSetup {
  setup_id: string;
  lock_id: string;
  encoder_profile: string;
}

export interface RoomState extends Registration {
  registration_number: string;
  key_card_setup: KeyCardSetup | null;
  revision: number;
}

export interface RoomEdit {
  expected_revision: number;
  patch: Partial<RoomDetails>;
}

const detailKeys = ["status", "rate_class", "housekeeping_notes", "last_cleaned_at"] as const;

export class InvalidInput extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidInput("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  const record = object(value);
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new InvalidInput(`Unknown field ${key}`);
  }
  return record;
}

function string(value: unknown, name: string, maximum: number, mayBeEmpty = false): string {
  if (typeof value !== "string" || (!mayBeEmpty && !value.trim()) ||
      value.length > maximum || value.includes("\0") || !value.isWellFormed()) {
    throw new InvalidInput(`Invalid ${name}`);
  }
  return value;
}

export function roomId(hotelCode: unknown, roomNumber: unknown): RoomId {
  const id = {
    hotel_code: string(hotelCode, "hotel_code", 64),
    room_number: string(roomNumber, "room_number", 64),
  };
  if ([id.hotel_code, id.room_number].some((part) => part === "." || part === "..")) {
    throw new InvalidInput("Room identity cannot contain a dot path segment");
  }
  return id;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function flowId(id: RoomId): string {
  return `room-${digest([id.hotel_code, id.room_number])}`;
}

function status(value: unknown): RoomStatus {
  const matching = statuses.find((item) => item === value);
  if (!matching) throw new InvalidInput(`status must be one of ${statuses.join(", ")}`);
  return matching;
}

function cleanedAt(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    const date = new Date(value);
    const canonical = value.includes(".") ? value : value.replace("Z", ".000Z");
    if (Number.isFinite(date.getTime()) && date.toISOString() === canonical) return value;
  }
  throw new InvalidInput("last_cleaned_at must be a UTC ISO 8601 timestamp or null");
}

export function registration(value: unknown): Registration {
  const record = fields(value, ["hotel_code", "room_number", ...detailKeys]);
  return {
    ...roomId(record.hotel_code, record.room_number),
    status: status(record.status),
    rate_class: string(record.rate_class, "rate_class", 128),
    housekeeping_notes: string(record.housekeeping_notes, "housekeeping_notes", 4000, true),
    last_cleaned_at: cleanedAt(record.last_cleaned_at),
  };
}

export function revision(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new InvalidInput(`Revision must be an integer greater than or equal to ${minimum}`);
  }
  return value;
}

export function edit(value: unknown): RoomEdit {
  const record = fields(value, ["expected_revision", "patch"]);
  const input = fields(record.patch, detailKeys);
  if (!Object.keys(input).length) throw new InvalidInput("Patch must contain at least one field");
  const patch: Partial<RoomDetails> = {};
  if ("status" in input) patch.status = status(input.status);
  if ("rate_class" in input) patch.rate_class = string(input.rate_class, "rate_class", 128);
  if ("housekeeping_notes" in input) {
    patch.housekeeping_notes = string(input.housekeeping_notes, "housekeeping_notes", 4000, true);
  }
  if ("last_cleaned_at" in input) patch.last_cleaned_at = cleanedAt(input.last_cleaned_at);
  return { expected_revision: revision(record.expected_revision, 1), patch };
}

export const registrationCodec = jsonCodec<Registration>({
  typeName: "Registration",
  decode: registration,
});

export const editCodec = jsonCodec<RoomEdit>({ typeName: "RoomEdit", decode: edit });

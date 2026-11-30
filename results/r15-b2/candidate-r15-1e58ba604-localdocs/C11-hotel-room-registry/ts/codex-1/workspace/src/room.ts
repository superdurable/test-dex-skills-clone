import { createHash } from "node:crypto";

export const roomStatuses = [
  "clean_and_vacant",
  "occupied",
  "needs_cleaning",
  "out_of_order",
] as const;

export interface RoomId {
  hotelCode: string;
  roomNumber: string;
}

export interface RoomDetails {
  status: (typeof roomStatuses)[number];
  rateClass: string;
  housekeepingNotes: string;
  lastCleanedAt: string | null;
}

export type Registration = RoomId & RoomDetails;

export interface KeyCardSetup {
  setupId: string;
  lockId: string;
  encoderProfile: string;
}

export interface RoomState extends Registration {
  registrationNumber: string;
  keyCardSetup: KeyCardSetup | null;
  revision: number;
}

export interface RoomEdit {
  expectedRevision: number;
  changes: Partial<RoomDetails>;
}

export class InputError extends Error {}

export function roomFlowId({ hotelCode, roomNumber }: RoomId): string {
  return "room-" + digest([hotelCode, roomNumber]);
}

export function registrationFingerprint(room: Registration): string {
  return digest([
    room.hotelCode, room.roomNumber, room.status, room.rateClass,
    room.housekeepingNotes, room.lastCleanedAt,
  ]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InputError("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

function field(value: unknown, name: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "") ||
      value.includes("\u0000") || !value.isWellFormed()) {
    throw new InputError(`${name} must be a valid ${allowEmpty ? "" : "non-empty "}string.`);
  }
  return value;
}

export function parseRoomId(hotelCode: unknown, roomNumber: unknown): RoomId {
  const hotel = field(hotelCode, "hotelCode");
  const room = field(roomNumber, "roomNumber");
  if (Buffer.byteLength(hotel) > 128 || Buffer.byteLength(room) > 128) {
    throw new InputError("hotelCode and roomNumber must each fit within 128 UTF-8 bytes.");
  }
  return { hotelCode: hotel, roomNumber: room };
}

function status(value: unknown): RoomDetails["status"] {
  const match = roomStatuses.find((candidate) => candidate === value);
  if (!match) throw new InputError(`status must be one of ${roomStatuses.join(", ")}.`);
  return match;
}

function lastCleanedAt(value: unknown): string | null {
  if (value === null) return null;
  const invalid = () => new InputError("lastCleanedAt must be an RFC 3339 timestamp or null.");
  if (typeof value !== "string") throw invalid();
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) throw invalid();
  const date = match[1];
  const midnight = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) {
    throw invalid();
  }
  return value;
}

export function parseRegistration(value: unknown): Registration {
  const room = object(value);
  for (const name of Object.keys(room)) {
    if (!["hotelCode", "roomNumber", "status", "rateClass", "housekeepingNotes", "lastCleanedAt"].includes(name)) {
      throw new InputError(`Unknown registration field ${name}.`);
    }
  }
  return {
    ...parseRoomId(room.hotelCode, room.roomNumber),
    status: status(room.status),
    rateClass: field(room.rateClass, "rateClass"),
    housekeepingNotes: field(room.housekeepingNotes, "housekeepingNotes", true),
    lastCleanedAt: lastCleanedAt(room.lastCleanedAt),
  };
}

export function parseRevision(value: unknown, name: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new InputError(`${name} must be an integer of at least ${min}.`);
  }
  return value;
}

export function parseRoomEdit(value: unknown): RoomEdit {
  const edit = object(value);
  for (const name of Object.keys(edit)) {
    if (name !== "expectedRevision" && name !== "changes") {
      throw new InputError(`Unknown edit field ${name}.`);
    }
  }
  const changes = object(edit.changes);
  const patch: Partial<RoomDetails> = {};
  for (const name of Object.keys(changes)) {
    switch (name) {
      case "status": patch.status = status(changes.status); break;
      case "rateClass": patch.rateClass = field(changes.rateClass, name); break;
      case "housekeepingNotes": patch.housekeepingNotes = field(changes.housekeepingNotes, name, true); break;
      case "lastCleanedAt": patch.lastCleanedAt = lastCleanedAt(changes.lastCleanedAt); break;
      default: throw new InputError(`Unknown room field ${name}.`);
    }
  }
  if (Object.keys(patch).length === 0) throw new InputError("Provide at least one change.");
  return { expectedRevision: parseRevision(edit.expectedRevision, "expectedRevision", 1), changes: patch };
}

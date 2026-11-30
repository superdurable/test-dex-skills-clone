import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

const statuses = ["clean_and_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
type Status = (typeof statuses)[number];

export interface RoomId {
  hotelCode: string;
  roomNumber: string;
}

export interface RoomDetails {
  status: Status;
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
  keyCardStatus: "pending" | "ready";
  keyCardSetup: KeyCardSetup | null;
}

export type RoomSnapshot = RoomState & { revision: number };

export interface EditRoom {
  expectedRevision: number;
  changes: Partial<RoomDetails>;
}

export class InvalidInput extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new InvalidInput("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maxLength || value.includes("\0") ||
      !value.isWellFormed() || (!allowEmpty && (!value || value !== value.trim()))) {
    throw new InvalidInput(`Invalid ${name}`);
  }
  return value;
}

export function roomId(hotelCode: unknown, roomNumber: unknown): RoomId {
  const hotel = text(hotelCode, "hotelCode", 128);
  const room = text(roomNumber, "roomNumber", 128);
  if ([hotel, room].some((segment) => segment === "." || segment === "..")) {
    throw new InvalidInput("Room identifiers cannot be URL dot segments");
  }
  return { hotelCode: hotel, roomNumber: room };
}

export function roomFlowId({ hotelCode, roomNumber }: RoomId): string {
  const key = createHash("sha256").update(JSON.stringify([hotelCode, roomNumber])).digest("hex");
  return `hotel-room-${key}`;
}

function roomStatus(value: unknown): Status {
  for (const status of statuses) {
    if (value === status) return status;
  }
  throw new InvalidInput(`status must be one of ${statuses.join(", ")}`);
}

function lastCleanedAt(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    throw new InvalidInput("lastCleanedAt must be a UTC ISO timestamp or null");
  }

  const date = new Date(value);
  // Date.parse can normalize nonexistent dates, such as February 30.
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new InvalidInput("Invalid lastCleanedAt");
  }
  return date.toISOString();
}

const detailKeys = ["status", "rateClass", "housekeepingNotes", "lastCleanedAt"] as const;
const registrationKeys = new Set<string>(["hotelCode", "roomNumber", ...detailKeys]);

export function registration(value: unknown): Registration {
  const input = object(value);
  if (Object.keys(input).some((key) => !registrationKeys.has(key))) {
    throw new InvalidInput("Unexpected registration field");
  }
  return {
    ...roomId(input.hotelCode, input.roomNumber),
    status: roomStatus(input.status),
    rateClass: text(input.rateClass, "rateClass", 128),
    housekeepingNotes: text(input.housekeepingNotes, "housekeepingNotes", 4000, true),
    lastCleanedAt: lastCleanedAt(input.lastCleanedAt),
  };
}

export function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidInput("Revision must be a non-negative safe integer");
  }
  return value;
}

export function editRoom(value: unknown): EditRoom {
  const input = object(value);
  if (Object.keys(input).some((key) => key !== "expectedRevision" && key !== "changes")) {
    throw new InvalidInput("Unexpected edit field");
  }
  const expectedRevision = revision(input.expectedRevision);
  const patch = object(input.changes);
  const changes: Partial<RoomDetails> = {};

  if (Object.keys(patch).length === 0) throw new InvalidInput("Provide at least one change");
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case "status": changes.status = roomStatus(value); break;
      case "rateClass": changes.rateClass = text(value, key, 128); break;
      case "housekeepingNotes": changes.housekeepingNotes = text(value, key, 4000, true); break;
      case "lastCleanedAt": changes.lastCleanedAt = lastCleanedAt(value); break;
      default: throw new InvalidInput(`Field cannot be edited: ${key}`);
    }
  }
  return { expectedRevision, changes };
}

export function sameRegistration(first: Registration, second: Registration): boolean {
  return first.hotelCode === second.hotelCode && first.roomNumber === second.roomNumber &&
    detailKeys.every((key) => first[key] === second[key]);
}

export const registrationCodec = jsonCodec<Registration>({ typeName: "Registration", decode: registration });
export const editRoomCodec = jsonCodec<EditRoom>({ typeName: "EditRoom", decode: editRoom });

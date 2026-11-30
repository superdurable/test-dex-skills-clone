import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

export interface RoomIdentity {
  hotelCode: string;
  roomNumber: string;
}

const statuses = ["clean_and_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = typeof statuses[number];

interface RoomDetails {
  status: RoomStatus;
  rateClass: string;
  housekeepingNotes: string;
  lastCleanedAt: string | null;
}

export type Registration = RoomIdentity & RoomDetails;

export interface KeyCardSetup {
  setupId: string;
  lockId: string;
  encoderProfile: string;
}

export interface Room extends Registration {
  registrationNumber: string;
  keyCardSetup: KeyCardSetup | null;
}

export interface RoomSnapshot extends Room {
  revision: string;
}

export interface RoomUpdate {
  expectedRevision: string;
  changes: Partial<RoomDetails>;
}

export class InputError extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function fieldText(value: unknown, field: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maxLength || !value.isWellFormed() ||
      value.includes("\0") || (!allowEmpty && value.trim().length === 0)) {
    throw new InputError(`Invalid ${field}`);
  }
  return value;
}

function status(value: unknown): RoomStatus {
  const match = statuses.find((candidate) => candidate === value);
  if (!match) throw new InputError("Invalid status");
  return match;
}

function lastCleanedAt(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) {
    const date = new Date(value);
    const withMillis = value.length === 20 ? value.replace("Z", ".000Z") : value;
    if (!value.startsWith("0000") && Number.isFinite(date.getTime()) && date.toISOString() === withMillis) {
      return value;
    }
  }
  throw new InputError("lastCleanedAt must be a UTC ISO 8601 timestamp or null");
}

function checkFields(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const field of Object.keys(input)) {
    if (!allowed.includes(field)) throw new InputError(`Unexpected field ${field}`);
  }
}

export function roomIdentity(hotelCode: unknown, roomNumber: unknown): RoomIdentity {
  return {
    hotelCode: fieldText(hotelCode, "hotelCode", 128),
    roomNumber: fieldText(roomNumber, "roomNumber", 128),
  };
}

export function roomFlowId(identity: RoomIdentity): string {
  const key = JSON.stringify([identity.hotelCode, identity.roomNumber]);
  return `room-${createHash("sha256").update(key).digest("hex")}`;
}

const detailFields = ["status", "rateClass", "housekeepingNotes", "lastCleanedAt"];

export function parseRegistration(value: unknown): Registration {
  const input = object(value);
  checkFields(input, ["hotelCode", "roomNumber", ...detailFields]);
  return {
    ...roomIdentity(input.hotelCode, input.roomNumber),
    status: status(input.status),
    rateClass: fieldText(input.rateClass, "rateClass", 128),
    housekeepingNotes: fieldText(input.housekeepingNotes, "housekeepingNotes", 8_192, true),
    lastCleanedAt: lastCleanedAt(input.lastCleanedAt),
  };
}

export function revisionNumber(value: unknown): bigint {
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value)) {
    const revision = BigInt(value);
    if (revision <= 9_223_372_036_854_775_807n) return revision;
  }
  throw new InputError("Expected a decimal revision string");
}

export function parseUpdate(value: unknown): RoomUpdate {
  const input = object(value);
  checkFields(input, ["expectedRevision", "changes"]);
  const expectedRevision = revisionNumber(input.expectedRevision).toString();
  const fields = object(input.changes);
  checkFields(fields, detailFields);
  if (Object.keys(fields).length === 0) throw new InputError("Provide at least one change");
  const changes: RoomUpdate["changes"] = {};
  if ("status" in fields) changes.status = status(fields.status);
  if ("rateClass" in fields) changes.rateClass = fieldText(fields.rateClass, "rateClass", 128);
  if ("housekeepingNotes" in fields) {
    changes.housekeepingNotes = fieldText(fields.housekeepingNotes, "housekeepingNotes", 8_192, true);
  }
  if ("lastCleanedAt" in fields) changes.lastCleanedAt = lastCleanedAt(fields.lastCleanedAt);
  return { expectedRevision, changes };
}

export function sameRegistration(left: Registration, right: Registration): boolean {
  return left.hotelCode === right.hotelCode && left.roomNumber === right.roomNumber &&
    left.status === right.status && left.rateClass === right.rateClass &&
    left.housekeepingNotes === right.housekeepingNotes && left.lastCleanedAt === right.lastCleanedAt;
}

export const registrationCodec = jsonCodec({ typeName: "Registration", decode: parseRegistration });
export const updateCodec = jsonCodec({ typeName: "RoomUpdate", decode: parseUpdate });

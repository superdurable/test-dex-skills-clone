import { Attribute, int64Codec, jsonCodec, stringCodec } from "@superdurable/dex";

export const STATUSES = ["clean_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof STATUSES)[number];

/** What a manager supplies to register a room. Two registrations are "the same" when these are equal. */
export interface RoomDetails {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly rateClass: string;
  readonly status: RoomStatus;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string; // ISO-8601 or "" when never cleaned
}

export interface RoomView {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: string;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string;
  readonly registrationState: string; // pending | registered
  readonly registrationNumber: string;
  readonly keyCardState: string; // pending | ready | failed
  readonly keyCard: { readonly setupId: string; readonly lockId: string; readonly encoderProfile: string } | null;
  /** Increases on every committed change of the room (including key-card results). */
  readonly version: number;
}

export interface RoomChange {
  /** Optional optimistic check: refuse when the room has moved past the version the person saw. */
  readonly expectedVersion?: number;
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly setNotes?: string;
  readonly appendNote?: string;
  /** Housekeeping finished: room becomes clean_vacant and last-cleaned time is recorded. */
  readonly markCleaned?: boolean;
  readonly cleanedAt?: string;
}

export type ChangeOutcome =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false; readonly reason: "not_registered" | "stale" | "invalid" | "occupied"; readonly detail: string; readonly version: number };

export const roomDetailsCodec = jsonCodec<RoomDetails>({ typeName: "RoomDetails", decode: (v) => v as RoomDetails });
export const roomChangeCodec = jsonCodec<RoomChange>({ typeName: "RoomChange", decode: (v) => v as RoomChange });
export const changeOutcomeCodec = jsonCodec<ChangeOutcome>({ typeName: "ChangeOutcome", decode: (v) => v as ChangeOutcome });

// Attribute names become snake_case columns of the room_states table (see sql/room_states.sql).
// Every attribute is projected; hotel_code and room_number come from the Flow ID row key.
const sync = <T>(a: Attribute<T>) => a.syncToAttributeStore();
export const status = sync(new Attribute("status", stringCodec));
export const rateClass = sync(new Attribute("rateClass", stringCodec));
export const housekeepingNotes = sync(new Attribute("housekeepingNotes", stringCodec));
export const lastCleanedAt = sync(new Attribute("lastCleanedAt", stringCodec));
export const registrationState = sync(new Attribute("registrationState", stringCodec));
export const registrationNumber = sync(new Attribute("registrationNumber", stringCodec));
export const keyCardState = sync(new Attribute("keyCardState", stringCodec));
export const keyCardSetupId = sync(new Attribute("keyCardSetupId", stringCodec));
export const keyCardLockId = sync(new Attribute("keyCardLockId", stringCodec));
export const keyCardEncoderProfile = sync(new Attribute("keyCardEncoderProfile", stringCodec));
export const version = sync(new Attribute("version", int64Codec));

export const ALL_ATTRIBUTES = [
  status, rateClass, housekeepingNotes, lastCleanedAt, registrationState, registrationNumber,
  keyCardState, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, version,
] as const;

export function roomFlowId(hotelCode: string, roomNumber: string): string {
  return `room@${hotelCode}@${roomNumber}`;
}

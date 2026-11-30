import { jsonCodec } from "@superdurable/dex";

export const ROOM_STATUSES = ["clean_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

/** Business facts supplied when a manager registers a room. */
export interface RoomDetails {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
}

/** A partial change; only the present fields change. lastCleanedAt is supplied by the trusted caller. */
export interface RoomPatch {
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly housekeepingNotes?: string;
  readonly lastCleanedAt?: string;
}

/** One consistent snapshot of a room. */
export interface RoomState {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt?: string;
  /** Absent until key-card setup finishes. */
  readonly keyCardResult?: string;
  /** Increases by one on every change, including the key-card result. */
  readonly revision: bigint;
}

export function roomFlowId(hotelCode: string, roomNumber: string): string {
  return `${hotelCode}~${roomNumber}`;
}

const HOTEL_CODE = /^[A-Z0-9]{2,10}$/;
const ROOM_NUMBER = /^[A-Za-z0-9]{1,10}$/;

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  return value;
}

export function validateRoomDetails(value: unknown): RoomDetails {
  const v = (value ?? {}) as Record<string, unknown>;
  const hotelCode = text(v.hotelCode, "hotelCode");
  const roomNumber = text(v.roomNumber, "roomNumber");
  const rateClass = text(v.rateClass, "rateClass");
  const housekeepingNotes = v.housekeepingNotes === undefined ? "" : text(v.housekeepingNotes, "housekeepingNotes");
  // The "~" separator in the Flow ID is the Attribute Store row key, so both parts must exclude it.
  if (!HOTEL_CODE.test(hotelCode)) throw new TypeError("invalid hotelCode");
  if (!ROOM_NUMBER.test(roomNumber)) throw new TypeError("invalid roomNumber");
  if (rateClass.trim() === "") throw new TypeError("rateClass must not be empty");
  return { hotelCode, roomNumber, rateClass, housekeepingNotes };
}

export const roomDetailsCodec = jsonCodec<RoomDetails>({ typeName: "RoomDetails", decode: validateRoomDetails });

export function validateRoomPatch(value: unknown): RoomPatch {
  const v = (value ?? {}) as Record<string, unknown>;
  const patch: { -readonly [K in keyof RoomPatch]: RoomPatch[K] } = {};
  if (v.status !== undefined) {
    if (!(ROOM_STATUSES as readonly unknown[]).includes(v.status)) throw new TypeError("invalid status");
    patch.status = v.status as RoomStatus;
  }
  if (v.rateClass !== undefined) {
    if (text(v.rateClass, "rateClass").trim() === "") throw new TypeError("rateClass must not be empty");
    patch.rateClass = v.rateClass as string;
  }
  if (v.housekeepingNotes !== undefined) patch.housekeepingNotes = text(v.housekeepingNotes, "housekeepingNotes");
  if (v.lastCleanedAt !== undefined) {
    const at = text(v.lastCleanedAt, "lastCleanedAt");
    if (Number.isNaN(Date.parse(at))) throw new TypeError("lastCleanedAt must be an ISO timestamp");
    patch.lastCleanedAt = at;
  }
  if (Object.keys(patch).length === 0) throw new TypeError("a change must set at least one field");
  return patch;
}

export const roomPatchCodec = jsonCodec<RoomPatch>({ typeName: "RoomPatch", decode: validateRoomPatch });

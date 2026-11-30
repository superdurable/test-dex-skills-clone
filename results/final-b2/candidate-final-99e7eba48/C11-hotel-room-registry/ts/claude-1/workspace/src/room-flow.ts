import {
  Attribute, AsyncContext, InitialAttribute, Channel, Context, Flow, IdReusePolicy, PersistenceSchema, RPCResult, Step,
  StepDecision, StepList, StepOptions, Wait, goTo, int64Codec, jsonCodec, rpc, stringCodec,
} from "@superdurable/dex";
import { provisionKeyCards } from "./services.js";

export const ROOM_STATUSES = ["clean_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

/** Business facts supplied when a manager registers a room. */
export interface RoomDetails {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string; // ISO-8601 from the caller; "" when never cleaned
}

/** A partial change from a device. Absent fields stay as they are. */
export interface RoomChange {
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly housekeepingNotes?: string;
  readonly lastCleanedAt?: string;
  /** When set, the change applies only if the room is still at this version. */
  readonly expectedVersion?: string;
}

export interface RoomView {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string;
  readonly keyCardResult: string; // "" until key-card setup finishes
  readonly version: string; // bigint as string; grows with every change
}

export type ChangeOutcome =
  | { readonly outcome: "applied"; readonly room: RoomView }
  | { readonly outcome: "stale"; readonly room: RoomView }
  | { readonly outcome: "invalid"; readonly reason: string };

export function roomFlowId(hotelCode: string, roomNumber: string): string {
  return `room.${hotelCode}.${roomNumber}`;
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export function validateRoomDetails(details: RoomDetails): string | undefined {
  if (!ID_PATTERN.test(details.hotelCode)) return "hotelCode must be letters, digits, '_' or '-'";
  if (!ID_PATTERN.test(details.roomNumber)) return "roomNumber must be letters, digits, '_' or '-'";
  if (!ROOM_STATUSES.includes(details.status)) return `unknown status ${String(details.status)}`;
  if (typeof details.rateClass !== "string" || details.rateClass === "") return "rateClass is required";
  if (typeof details.housekeepingNotes !== "string") return "housekeepingNotes must be a string";
  if (typeof details.lastCleanedAt !== "string") return "lastCleanedAt must be a string";
  return undefined;
}

const roomDetailsCodec = jsonCodec<RoomDetails>({
  typeName: "RoomDetails",
  decode: (value) => value as RoomDetails,
});
const roomChangeCodec = jsonCodec<RoomChange>({ typeName: "RoomChange", decode: (value) => value as RoomChange });
const changeOutcomeCodec = jsonCodec<ChangeOutcome>({ typeName: "ChangeOutcome", decode: (value) => value as ChangeOutcome });
const roomViewCodec = jsonCodec<RoomView>({ typeName: "RoomView", decode: (value) => value as RoomView });

// Synced Attribute names are the column names of the SQL table room_states. hotel_code and room_number
// are its key columns, filled by the store from the Flow ID, so those two Attributes are not synced.
export const hotelCode = new Attribute("hotel_code", stringCodec);
export const roomNumber = new Attribute("room_number", stringCodec);
export const status = new Attribute("status", stringCodec).syncToAttributeStore();
export const rateClass = new Attribute("rate_class", stringCodec).syncToAttributeStore();
export const housekeepingNotes = new Attribute("housekeeping_notes", stringCodec).syncToAttributeStore();
export const lastCleanedAt = new Attribute("last_cleaned_at", stringCodec).syncToAttributeStore();
export const keyCardResult = new Attribute("keycard_result", stringCodec).syncToAttributeStore();
/** Bumped on every committed change; front-desk watchers wait on it. Also the mutex for all writers. */
export const version = new Attribute("version", int64Codec).syncToAttributeStore();
/** Never published; keeps the room's record open for RPCs. */
const retireRoom = new Channel("retire-room", stringCodec);

function readRoom(context: Context): RoomView {
  return {
    hotelCode: hotelCode.get(context) ?? "",
    roomNumber: roomNumber.get(context) ?? "",
    status: (status.get(context) ?? "clean_vacant") as RoomStatus,
    rateClass: rateClass.get(context) ?? "",
    housekeepingNotes: housekeepingNotes.get(context) ?? "",
    lastCleanedAt: lastCleanedAt.get(context) ?? "",
    keyCardResult: keyCardResult.get(context) ?? "",
    version: String(version.get(context) ?? 0n),
  };
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Sets up key cards for the new room with the key-card system."
class ProvisionKeyCards implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public getStepType(): string { return "ProvisionKeyCards"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15 * 60_000,
      heartbeatTimeoutMs: 15 * 60_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 5 * 15 * 60_000 + 10 * 60_000 },
    };
  }
  public async execute(context: AsyncContext, details: RoomDetails): Promise<StepDecision> {
    // Idempotency identity is stable across retries.
    const result = await provisionKeyCards(`${context.flowId}:keycards`, details.hotelCode, details.roomNumber);
    return goTo(RecordKeyCards, result);
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Adds the key-card result to the room and publishes a new version."
class RecordKeyCards implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "RecordKeyCards"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [version.lock()], executeRetry: { maximumAttempts: 10 } };
  }
  public execute(context: Context, result: string): StepDecision {
    keyCardResult.set(context, result);
    version.set(context, (version.get(context) ?? 0n) + 1n);
    return goTo(KeepRoomRecord, "");
  }
}

// dex:group group-id:record group-label:"Room record"
// dex:explanation text:"Keeps the room's record open so devices can change it, until the room is retired."
class KeepRoomRecord implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "KeepRoomRecord"; }
  public waitFor(_context: Context, _input: string): Wait { return Wait.allOf(retireRoom.forOne()); }
  public execute(_context: Context, _input: string): StepDecision {
    return goTo(KeepRoomRecord, "");
  }
}

export class RoomFlow implements Flow<RoomDetails> {
  private readonly provisionKeyCards = new ProvisionKeyCards();
  private readonly recordKeyCards = new RecordKeyCards();
  private readonly keepRoomRecord = new KeepRoomRecord();

  public getFlowType(): string { return "RoomFlow"; }
  public getSteps(): StepList<RoomDetails> {
    return StepList.startStep(this.provisionKeyCards).otherSteps(this.recordKeyCards, this.keepRoomRecord);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt, keyCardResult, version],
      channels: [retireRoom],
    };
  }

  /** Every writer takes the version lock: a second concurrent change fails fast and its caller retries. */
  @rpc({ inputCodec: roomChangeCodec, outputCodec: changeOutcomeCodec, lockAttributes: [version.lock()] })
  public changeRoom(context: Context, change: RoomChange): RPCResult<ChangeOutcome> {
    if (change.status !== undefined && !ROOM_STATUSES.includes(change.status)) {
      return { output: { outcome: "invalid", reason: `unknown status ${String(change.status)}` } };
    }
    if (change.rateClass !== undefined && change.rateClass === "") {
      return { output: { outcome: "invalid", reason: "rateClass must not be empty" } };
    }
    if (change.expectedVersion !== undefined && change.expectedVersion !== String(version.get(context) ?? 0n)) {
      return { output: { outcome: "stale", room: readRoom(context) } };
    }
    if (change.status !== undefined) status.set(context, change.status);
    if (change.rateClass !== undefined) rateClass.set(context, change.rateClass);
    if (change.housekeepingNotes !== undefined) housekeepingNotes.set(context, change.housekeepingNotes);
    if (change.lastCleanedAt !== undefined) lastCleanedAt.set(context, change.lastCleanedAt);
    version.set(context, (version.get(context) ?? 0n) + 1n);
    return { output: { outcome: "applied", room: readRoom(context) } };
  }

  @rpc({ outputCodec: roomViewCodec })
  public getRoom(context: Context): RPCResult<RoomView> {
    return { output: readRoom(context) };
  }
}

/** Initial values commit together with the start, so the record is saved when the start returns. */
export function initialRoomAttributes(details: RoomDetails) {
  return [
    InitialAttribute.of(hotelCode, details.hotelCode),
    InitialAttribute.of(roomNumber, details.roomNumber),
    InitialAttribute.of(status, details.status),
    InitialAttribute.of(rateClass, details.rateClass),
    InitialAttribute.of(housekeepingNotes, details.housekeepingNotes),
    InitialAttribute.of(lastCleanedAt, details.lastCleanedAt),
    InitialAttribute.of(version, 1n),
  ];
}
export { IdReusePolicy };

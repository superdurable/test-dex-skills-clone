import {
  Attribute, AttributeMatch, ExecuteFailure, InitialAttribute, StepList, deadEnd, goTo, int64Codec,
  jsonCodec, rpc, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { requestRegistrationNumber, setUpKeyCards, type KeyCardSetup } from "./services.js";

export const ROOM_STATUSES = ["clean_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

/** Registration details; everything here must match for a repeated registration to be "the same". */
export interface RoomDetails {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly status: RoomStatus;
}

export interface RoomUpdate {
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly housekeepingNotes?: string;
  /** Optional optimistic check: refuse when the room is no longer at this version. */
  readonly expectedVersion?: number;
}

export interface RoomSnapshot {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string | null;
  readonly registrationNumber: string;
  readonly keyCards: { readonly state: "pending" | "ready" | "failed"; readonly setupId?: string; readonly lockId?: string; readonly encoderProfile?: string };
  /** Increases with every committed change; the front desk watches it. */
  readonly version: number;
}

export type UpdateOutcome =
  | { readonly applied: true; readonly room: RoomSnapshot }
  | { readonly applied: false; readonly reason: "not-ready" | "stale-version" | "invalid"; readonly detail: string };

/** Flow ID = business identity of the room (also the key of table room_states, see sql/). */
export function roomFlowId(hotelCode: string, roomNumber: string): string {
  return `room|${encodeURIComponent(hotelCode)}|${encodeURIComponent(roomNumber)}`;
}

// Attribute names are the column names of room_states (hotel_code and room_number come from the Flow ID).
const status = new Attribute("status", stringCodec).syncToAttributeStore();
const rateClass = new Attribute("rate_class", stringCodec).syncToAttributeStore();
const housekeepingNotes = new Attribute("housekeeping_notes", stringCodec).syncToAttributeStore();
const lastCleanedAt = new Attribute("last_cleaned_at", stringCodec).syncToAttributeStore();
const registrationNumber = new Attribute("registration_number", stringCodec).syncToAttributeStore();
const keyCardState = new Attribute("key_card_state", stringCodec).syncToAttributeStore();
const keyCardSetupId = new Attribute("key_card_setup_id", stringCodec).syncToAttributeStore();
const keyCardLockId = new Attribute("key_card_lock_id", stringCodec).syncToAttributeStore();
const keyCardEncoderProfile = new Attribute("key_card_encoder_profile", stringCodec).syncToAttributeStore();
const version = new Attribute("version", int64Codec).syncToAttributeStore();

export const roomAttributes = {
  status, rateClass, housekeepingNotes, lastCleanedAt, registrationNumber,
  keyCardState, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, version,
};

// Every writer of the room record (RPCs and the Steps that record results) holds this one lock,
// and none of them makes an external call while holding it.
const recordLock = version.lock();

function bump(context: Context): void {
  version.set(context, (version.get(context) ?? 0n) + 1n);
}

export function snapshotOf(context: Context, details: { hotelCode: string; roomNumber: string }): RoomSnapshot {
  const state = (keyCardState.get(context) ?? "pending") as "pending" | "ready" | "failed";
  return {
    hotelCode: details.hotelCode,
    roomNumber: details.roomNumber,
    status: (status.get(context) ?? "needs_cleaning") as RoomStatus,
    rateClass: rateClass.get(context) ?? "",
    housekeepingNotes: housekeepingNotes.get(context) ?? "",
    lastCleanedAt: lastCleanedAt.get(context) ?? null,
    registrationNumber: registrationNumber.get(context) ?? "",
    keyCards: {
      state,
      setupId: keyCardSetupId.get(context),
      lockId: keyCardLockId.get(context),
      encoderProfile: keyCardEncoderProfile.get(context),
    },
    version: Number(version.get(context) ?? 0n),
  };
}

export function initialAttributes(details: RoomDetails) {
  return [
    InitialAttribute.of(status, details.status),
    InitialAttribute.of(rateClass, details.rateClass),
    InitialAttribute.of(housekeepingNotes, details.housekeepingNotes),
    InitialAttribute.of(registrationNumber, ""),
    InitialAttribute.of(keyCardState, "pending"),
    InitialAttribute.of(version, 1n),
  ];
}

export const roomDetailsCodec = jsonCodec<RoomDetails>();
interface Registration extends RoomDetails { readonly registrationNumber: string }
const registrationCodec = jsonCodec<Registration>();
interface KeyCards extends RoomDetails { readonly result: KeyCardSetup }
const keyCardsCodec = jsonCodec<KeyCards>();

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Ask the property management system for the room's registration number."
class RequestRegistration implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public getStepType(): string { return "RequestRegistration"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 };
  }
  public async execute(context: AsyncContext, room: RoomDetails): Promise<StepDecision> {
    // Same reference on every retry, so the PMS returns the same number.
    const number = await requestRegistrationNumber(
      `${context.flowId}:registration`, room.hotelCode, room.roomNumber, context.cancellationSignal,
    );
    return goTo(RecordRegistration, { ...room, registrationNumber: number });
  }
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Save the registration number in the room record."
class RecordRegistration implements Step<Registration> {
  public readonly inputCodec = registrationCodec;
  public getStepType(): string { return "RecordRegistration"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [recordLock] }; }
  public execute(context: Context, room: Registration): StepDecision {
    registrationNumber.set(context, room.registrationNumber);
    bump(context);
    return goTo(SetUpKeyCards, room);
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Set up the door lock and card encoder; this call takes minutes."
class SetUpKeyCards implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public getStepType(): string { return "SetUpKeyCards"; }
  public getStepOptions(): StepOptions {
    return {
      // The service answers within 8 minutes; it is silent meanwhile, so the heartbeat deadline matches.
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 5 * 60_000, totalDurationMs: 24 * 3_600_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordKeyCardsFailure),
    };
  }
  public async execute(context: AsyncContext, room: RoomDetails): Promise<StepDecision> {
    // No lock is held here. The reference makes repeated setups one setup.
    const result = await setUpKeyCards(
      `${context.flowId}:key-cards`, room.hotelCode, room.roomNumber, context.cancellationSignal,
    );
    return goTo(RecordKeyCards, { ...room, result });
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Add the key-card result to the room record."
class RecordKeyCards implements Step<KeyCards> {
  public readonly inputCodec = keyCardsCodec;
  public getStepType(): string { return "RecordKeyCards"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [recordLock] }; }
  public execute(context: Context, input: KeyCards): StepDecision {
    keyCardSetupId.set(context, input.result.setup_id);
    keyCardLockId.set(context, input.result.lock_id);
    keyCardEncoderProfile.set(context, input.result.encoder_profile);
    keyCardState.set(context, "ready");
    bump(context);
    return deadEnd();
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Record that key-card setup gave up after its retries."
class RecordKeyCardsFailure implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public getStepType(): string { return "RecordKeyCardsFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [recordLock] }; }
  public execute(context: Context, _room: RoomDetails): StepDecision {
    keyCardState.set(context, "failed");
    bump(context);
    return deadEnd();
  }
}

const updateCodec = jsonCodec<RoomUpdate & { readonly hotelCode: string; readonly roomNumber: string }>();
const outcomeCodec = jsonCodec<UpdateOutcome>();

export class RoomFlow implements Flow<RoomDetails> {
  private readonly requestRegistration = new RequestRegistration();
  private readonly recordRegistration = new RecordRegistration();
  private readonly setUpKeyCards = new SetUpKeyCards();
  private readonly recordKeyCards = new RecordKeyCards();
  private readonly recordKeyCardsFailure = new RecordKeyCardsFailure();

  public getFlowType(): string { return "RoomFlow"; }

  public getSteps(): StepList<RoomDetails> {
    return StepList.startStep(this.requestRegistration).otherSteps(
      this.recordRegistration, this.setUpKeyCards, this.recordKeyCards, this.recordKeyCardsFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        status, rateClass, housekeepingNotes, lastCleanedAt, registrationNumber,
        keyCardState, keyCardSetupId, keyCardLockId, keyCardEncoderProfile, version,
      ],
    };
  }

  /**
   * One short read-modify-write under the record lock: concurrent changes run one after another,
   * each on the state the previous one committed. A caller whose lock wait fails gets a lock
   * conflict error and is told to try again.
   */
  @rpc({ inputCodec: updateCodec, outputCodec: outcomeCodec, lockAttributes: [recordLock], timeoutMs: 15_000 })
  public updateRoom(
    context: Context, input: RoomUpdate & { readonly hotelCode: string; readonly roomNumber: string },
  ): RPCResult<UpdateOutcome> {
    if ((registrationNumber.get(context) ?? "") === "") {
      return { output: { applied: false, reason: "not-ready", detail: "room registration is not complete yet" } };
    }
    const current = Number(version.get(context) ?? 0n);
    if (input.expectedVersion !== undefined && input.expectedVersion !== current) {
      return { output: { applied: false, reason: "stale-version", detail: `room is at version ${current}` } };
    }
    if (input.status !== undefined && !ROOM_STATUSES.includes(input.status)) {
      return { output: { applied: false, reason: "invalid", detail: `unknown status ${String(input.status)}` } };
    }
    if (input.status !== undefined) {
      status.set(context, input.status);
      if (input.status === "clean_vacant") lastCleanedAt.set(context, new Date().toISOString());
    }
    if (input.rateClass !== undefined) rateClass.set(context, input.rateClass);
    if (input.housekeepingNotes !== undefined) housekeepingNotes.set(context, input.housekeepingNotes);
    bump(context);
    return { output: { applied: true, room: snapshotOf(context, input) } };
  }
}

export { AttributeMatch };

import {
  Attribute,
  ExecuteFailure,
  deadEnd,
  goTo,
  int64Codec,
  rpc,
  stringCodec,
  StepList,
  StepRef,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { KeyCardService } from "./key-cards.js";
import { roomDetailsCodec, roomPatchCodec, type RoomDetails, type RoomPatch } from "./room-model.js";

/** Name of the Attribute Store (see attribute-store.yaml) that feeds the room_states table. */
export const ROOM_STATES_STORE = "room_states";

// Attribute names are the room_states column names (snake_case naming). Every one syncs to the table.
export const roomStatus = new Attribute("status", stringCodec).syncToAttributeStore();
export const roomRateClass = new Attribute("rate_class", stringCodec).syncToAttributeStore();
export const roomHousekeepingNotes = new Attribute("housekeeping_notes", stringCodec).syncToAttributeStore();
export const roomLastCleanedAt = new Attribute("last_cleaned_at", stringCodec).syncToAttributeStore();
export const roomKeyCardResult = new Attribute("key_card_result", stringCodec).syncToAttributeStore();
/** Counts every change. Also the lock every writer takes, and the value watchers wait on. */
export const roomRevision = new Attribute("revision", int64Codec).syncToAttributeStore();

function bumpRevision(context: Context): bigint {
  const next = roomRevision.get(context) + 1n;
  roomRevision.set(context, next);
  return next;
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Sets up the key-card system for the room; this takes several minutes."
class SetUpKeyCards implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;

  public constructor(private readonly keyCards: KeyCardService) {}

  public getStepType(): string {
    return "SetUpKeyCards";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30 * 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordKeyCardFailure),
    };
  }

  public async execute(context: AsyncContext, room: RoomDetails): Promise<StepDecision> {
    // The Flow ID is the idempotency identity: a retried attempt cannot set up cards twice.
    const result = await this.keyCards.setUpKeyCards(room.hotelCode, room.roomNumber, context.flowId);
    return goTo(new StepRef("RecordKeyCardResult"), result);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Adds the key-card result to the room under the same lock as every other change."
class RecordKeyCardResult implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecordKeyCardResult";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [roomRevision.lock()] };
  }

  public execute(context: Context, keyCardResult: string): StepDecision {
    roomKeyCardResult.set(context, keyCardResult);
    bumpRevision(context);
    return deadEnd();
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Records that key-card setup failed so staff can see it."
class RecordKeyCardFailure implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;

  public getStepType(): string {
    return "RecordKeyCardFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [roomRevision.lock()] };
  }

  public execute(context: Context, _room: RoomDetails): StepDecision {
    roomKeyCardResult.set(context, "failed");
    bumpRevision(context);
    return deadEnd();
  }
}

/**
 * The live record of one room. Flow ID is "<hotelCode>~<roomNumber>".
 * The Flow stays open after key-card setup so it can take changes; it has no completing Step.
 */
export class RoomFlow implements Flow<RoomDetails> {
  private readonly setUpKeyCards: SetUpKeyCards;
  private readonly recordKeyCardResult = new RecordKeyCardResult();
  private readonly recordKeyCardFailure = new RecordKeyCardFailure();

  public constructor(keyCards: KeyCardService) {
    this.setUpKeyCards = new SetUpKeyCards(keyCards);
  }

  public getFlowType(): string {
    return "RoomFlow";
  }

  public getSteps(): StepList<RoomDetails> {
    return StepList.startStep(this.setUpKeyCards).otherSteps(this.recordKeyCardResult, this.recordKeyCardFailure);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        roomStatus,
        roomRateClass,
        roomHousekeepingNotes,
        roomLastCleanedAt,
        roomKeyCardResult,
        roomRevision,
      ],
    };
  }

  /**
   * Applies a partial change under the revision lock. A concurrent change makes this fail with
   * RpcLockConflictError before the handler runs, so nothing is applied and the caller retries.
   * Returns the new revision.
   */
  @rpc({
    inputCodec: roomPatchCodec,
    outputCodec: int64Codec,
    lockAttributes: [roomRevision.lock()],
  })
  public applyRoomChange(context: Context, patch: RoomPatch): RPCResult<bigint> {
    if (patch.status !== undefined) roomStatus.set(context, patch.status);
    if (patch.rateClass !== undefined) roomRateClass.set(context, patch.rateClass);
    if (patch.housekeepingNotes !== undefined) roomHousekeepingNotes.set(context, patch.housekeepingNotes);
    if (patch.lastCleanedAt !== undefined) roomLastCleanedAt.set(context, patch.lastCleanedAt);
    return { output: bumpRevision(context) };
  }
}

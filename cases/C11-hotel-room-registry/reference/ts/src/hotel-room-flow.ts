/** HotelRoomFlow: one long-lived Flow owns each guest room's live state. */

import {
  Attribute,
  ExecuteFailure,
  StepList,
  deadEnd,
  goTo,
  int64Codec,
  jsonCodec,
  rpc,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeKeyCardService, KeyCardSetup } from "./key-card-service.js";
import type { FakePropertyManagementSystem } from "./property-management-service.js";

/** Server-side Attribute Store that projects rooms to the PostgreSQL table room_states. */
export const ROOM_STATE_STORE = "roomStateStore";

export type RoomStatus = "cleanAndVacant" | "occupied" | "needsCleaning" | "outOfOrder";
export const ROOM_STATUSES: readonly RoomStatus[] = ["cleanAndVacant", "occupied", "needsCleaning", "outOfOrder"];

/** The complete registration details a manager submits. */
export interface RoomRegistration {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  /** RFC 3339 time the room was last cleaned. */
  readonly lastCleanedAt: string;
}

export interface RoomStatusChange {
  readonly status: RoomStatus;
  /** RFC 3339 time reported by the housekeeper's device; required for cleanAndVacant. */
  readonly cleanedAt?: string;
}

export interface HousekeepingNotesChange {
  readonly housekeepingNotes: string;
}

export interface RateClassChange {
  readonly rateClass: string;
}

export interface RoomState {
  /** Issued by the property management system when the record is saved. */
  readonly registrationNumber?: string;
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly housekeepingNotes?: string;
  readonly lastCleanedAt?: string;
  readonly keyCardSetup?: KeyCardSetup;
  /** Set when key-card setup failed after its retries. */
  readonly keyCardError?: string;
  /** 0 until the room record is saved. */
  readonly revision: number;
}

export type RoomChangeOutcome =
  | { readonly applied: true; readonly room: RoomState }
  | { readonly applied: false; readonly reason: string };

export function isRoomStatus(value: string): value is RoomStatus {
  return (ROOM_STATUSES as readonly string[]).includes(value);
}

// Every Step and RPC that changes the room locks revision and increments it in the same commit.
export const revision = new Attribute("revision", int64Codec);

const registrationNumberAttribute = new Attribute("registration_number", stringCodec).syncToAttributeStore();
const statusAttribute = new Attribute("status", stringCodec).syncToAttributeStore();
const rateClassAttribute = new Attribute("rate_class", stringCodec).syncToAttributeStore();
const housekeepingNotesAttribute = new Attribute("housekeeping_notes", stringCodec).syncToAttributeStore();
const lastCleanedAtAttribute = new Attribute("last_cleaned_at", stringCodec).syncToAttributeStore();
const keyCardSetupAttribute = new Attribute(
  "key_card_setup",
  jsonCodec<KeyCardSetup>({ typeName: "KeyCardSetup" }),
).syncToAttributeStore();
const keyCardErrorAttribute = new Attribute("key_card_error", stringCodec).syncToAttributeStore();

const KEY_CARD_ATTEMPT_LIMIT_MS = 15 * 60_000;
const KEY_CARD_RETRY_BUDGET_MS = 60 * 60_000;

function lockedRoomStepOptions(): StepOptions {
  return { executeLockAttributes: [revision.lock()] };
}

/** The registration plus the number the property system issued for it. */
export interface NumberedRoomRegistration {
  readonly registration: RoomRegistration;
  readonly registrationNumber: string;
}

// dex:group group-id:register group-label:"Register"
// dex:explanation text:"Get the room's registration number from the property system without holding the revision lock."
class IssueRegistrationNumber implements Step<RoomRegistration> {
  public constructor(private readonly propertySystem: FakePropertyManagementSystem) {}

  public getStepType(): string {
    return "IssueRegistrationNumber";
  }

  // Unlocked: the update RPCs take the revision lock, so no external call runs under it.
  public async execute(context: Context, registration: RoomRegistration): Promise<StepDecision> {
    const registrationNumber = await this.propertySystem.issueRoomRegistrationNumber(
      {
        reference: `${context.flowId}-registration`,
        hotelCode: registration.hotelCode,
        roomNumber: registration.roomNumber,
      },
      context.cancellationSignal,
    );
    return goTo(SaveRoomRecord, { registration, registrationNumber });
  }
}

// dex:group group-id:register group-label:"Register"
// dex:explanation text:"Save the room record with its registration number and set revision 1."
class SaveRoomRecord implements Step<NumberedRoomRegistration> {
  public getStepType(): string {
    return "SaveRoomRecord";
  }

  public getStepOptions(): StepOptions {
    return lockedRoomStepOptions();
  }

  public execute(context: Context, numbered: NumberedRoomRegistration): StepDecision {
    const { registration, registrationNumber } = numbered;
    // Re-check under the lock: a record already saved is never overwritten.
    if (revision.get(context) === 0n) {
      registrationNumberAttribute.set(context, registrationNumber);
      statusAttribute.set(context, registration.status);
      rateClassAttribute.set(context, registration.rateClass);
      housekeepingNotesAttribute.set(context, registration.housekeepingNotes);
      lastCleanedAtAttribute.set(context, registration.lastCleanedAt);
      revision.set(context, 1n);
    }
    return goTo(SetUpKeyCards, registration);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Set up the room's key cards without holding the room's revision lock."
class SetUpKeyCards implements Step<RoomRegistration> {
  public constructor(private readonly keyCards: FakeKeyCardService) {}

  public getStepType(): string {
    return "SetUpKeyCards";
  }

  public getStepOptions(): StepOptions {
    // The provider call is silent for minutes; the default heartbeat timeout would fail it.
    return {
      executeMethodTimeoutMs: KEY_CARD_ATTEMPT_LIMIT_MS,
      heartbeatTimeoutMs: KEY_CARD_ATTEMPT_LIMIT_MS,
      executeRetry: { maximumAttempts: 3, totalDurationMs: KEY_CARD_RETRY_BUDGET_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordKeyCardFailure),
    };
  }

  public async execute(context: Context, registration: RoomRegistration): Promise<StepDecision> {
    const setup = await this.keyCards.setUpRoomKeyCards(
      {
        reference: `${context.flowId}-keycards`,
        hotelCode: registration.hotelCode,
        roomNumber: registration.roomNumber,
      },
      context.cancellationSignal,
    );
    return goTo(RecordKeyCardResult, setup);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Add the key-card result to the room record and advance its revision."
class RecordKeyCardResult implements Step<KeyCardSetup> {
  public getStepType(): string {
    return "RecordKeyCardResult";
  }

  public getStepOptions(): StepOptions {
    return lockedRoomStepOptions();
  }

  public execute(context: Context, setup: KeyCardSetup): StepDecision {
    keyCardSetupAttribute.set(context, setup);
    revision.set(context, revision.get(context) + 1n);
    // No Step stays active; the room Flow keeps running so its RPCs accept later changes.
    return deadEnd();
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Record that key-card setup failed, keeping the room open for changes."
class RecordKeyCardFailure implements Step<RoomRegistration> {
  public getStepType(): string {
    return "RecordKeyCardFailure";
  }

  public getStepOptions(): StepOptions {
    return lockedRoomStepOptions();
  }

  public execute(context: Context, _registration: RoomRegistration): StepDecision {
    keyCardErrorAttribute.set(context, context.recoveryError?.detail ?? "key-card setup failed");
    revision.set(context, revision.get(context) + 1n);
    return deadEnd();
  }
}

export class HotelRoomFlow implements Flow<RoomRegistration> {
  public readonly revision = revision;
  public readonly registrationNumber = registrationNumberAttribute;
  public readonly status = statusAttribute;
  public readonly rateClass = rateClassAttribute;
  public readonly housekeepingNotes = housekeepingNotesAttribute;
  public readonly lastCleanedAt = lastCleanedAtAttribute;
  public readonly keyCardSetup = keyCardSetupAttribute;
  public readonly keyCardError = keyCardErrorAttribute;

  private readonly issueRegistrationNumber: IssueRegistrationNumber;
  private readonly saveRoomRecord = new SaveRoomRecord();
  private readonly setUpKeyCards: SetUpKeyCards;
  private readonly recordKeyCardResult = new RecordKeyCardResult();
  private readonly recordKeyCardFailure = new RecordKeyCardFailure();

  public constructor(propertySystem: FakePropertyManagementSystem, keyCards: FakeKeyCardService) {
    this.issueRegistrationNumber = new IssueRegistrationNumber(propertySystem);
    this.setUpKeyCards = new SetUpKeyCards(keyCards);
  }

  public getFlowType(): string {
    return "HotelRoomFlow";
  }

  public getSteps() {
    return StepList.startStep(this.issueRegistrationNumber).otherSteps(
      this.saveRoomRecord,
      this.setUpKeyCards,
      this.recordKeyCardResult,
      this.recordKeyCardFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        this.revision,
        this.registrationNumber,
        this.status,
        this.rateClass,
        this.housekeepingNotes,
        this.lastCleanedAt,
        this.keyCardSetup,
        this.keyCardError,
      ],
    };
  }

  @rpc({ lockAttributes: [revision.lock()] })
  public updateRoomStatus(context: Context, change: RoomStatusChange): RPCResult<RoomChangeOutcome> {
    const current = this.savedRevision(context);
    if (current === undefined) {
      return { output: { applied: false, reason: "the room record is not saved yet" } };
    }
    if (!isRoomStatus(change.status)) {
      return { output: { applied: false, reason: `unknown room status ${change.status}` } };
    }
    if (change.status === "cleanAndVacant") {
      if (change.cleanedAt === undefined || Number.isNaN(Date.parse(change.cleanedAt))) {
        return { output: { applied: false, reason: "a clean room needs the time it was cleaned" } };
      }
      this.lastCleanedAt.set(context, change.cleanedAt);
    }
    this.status.set(context, change.status);
    return { output: { applied: true, room: this.advanceRevision(context, current) } };
  }

  @rpc({ lockAttributes: [revision.lock()] })
  public updateHousekeepingNotes(
    context: Context,
    change: HousekeepingNotesChange,
  ): RPCResult<RoomChangeOutcome> {
    const current = this.savedRevision(context);
    if (current === undefined) {
      return { output: { applied: false, reason: "the room record is not saved yet" } };
    }
    this.housekeepingNotes.set(context, change.housekeepingNotes);
    return { output: { applied: true, room: this.advanceRevision(context, current) } };
  }

  @rpc({ lockAttributes: [revision.lock()] })
  public updateRateClass(context: Context, change: RateClassChange): RPCResult<RoomChangeOutcome> {
    const current = this.savedRevision(context);
    if (current === undefined) {
      return { output: { applied: false, reason: "the room record is not saved yet" } };
    }
    if (change.rateClass.trim().length === 0) {
      return { output: { applied: false, reason: "a rate class is required" } };
    }
    this.rateClass.set(context, change.rateClass);
    return { output: { applied: true, room: this.advanceRevision(context, current) } };
  }

  @rpc()
  public describeRoom(context: Context): RPCResult<RoomState> {
    return { output: this.readRoomState(context) };
  }

  /** Returns undefined until SaveRoomRecord has committed revision 1; an unset int64 reads as 0. */
  private savedRevision(context: Context): bigint | undefined {
    const current = this.revision.get(context);
    return current > 0n ? current : undefined;
  }

  private advanceRevision(context: Context, current: bigint): RoomState {
    this.revision.set(context, current + 1n);
    return this.readRoomState(context);
  }

  private readRoomState(context: Context): RoomState {
    const status = this.status.get(context);
    return {
      registrationNumber: this.registrationNumber.get(context),
      status: status !== undefined && isRoomStatus(status) ? status : undefined,
      rateClass: this.rateClass.get(context),
      housekeepingNotes: this.housekeepingNotes.get(context),
      lastCleanedAt: this.lastCleanedAt.get(context),
      keyCardSetup: this.keyCardSetup.get(context),
      keyCardError: this.keyCardError.get(context),
      revision: Number(this.revision.get(context)),
    };
  }
}

import {
  Attribute, AttributeMatch, StepList, StepRef, declareRPCMethod, deadEnd, doubleCodec, goTo, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const ROOM_STATUSES = ["clean_vacant", "occupied", "needs_cleaning", "out_of_order"] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

/** Business details a manager supplies when registering a room. */
export interface RoomDetails {
  readonly hotelCode: string;
  readonly roomNumber: string;
  readonly status: RoomStatus;
  readonly rateClass: string;
  readonly housekeepingNotes: string;
  readonly lastCleanedAt: string; // ISO time or "" when never cleaned
}

/** Partial change a staff member applies to an existing room. */
export interface RoomChange {
  readonly status?: RoomStatus;
  readonly rateClass?: string;
  readonly housekeepingNotes?: string;
  readonly lastCleanedAt?: string;
}

export interface RoomView extends RoomDetails {
  readonly revision: number;
  readonly registrationNumber: string;
  readonly keyCard: { setupId: string; lockId: string; encoderProfile: string } | null;
}

export const roomFlowId = (hotelCode: string, roomNumber: string): string => `room-${hotelCode.length}-${hotelCode}-${roomNumber}`; // unambiguous; ":" and "/" are reserved

// Attribute names are the PostgreSQL column names in room_states (snake_case).
const syncedString = (name: string) => new Attribute(name, stringCodec).syncToAttributeStore();
export const hotelCode = syncedString("hotel_code");
export const roomNumber = syncedString("room_number");
export const status = syncedString("status");
export const rateClass = syncedString("rate_class");
export const housekeepingNotes = syncedString("housekeeping_notes");
export const lastCleanedAt = syncedString("last_cleaned_at");
export const registrationNumber = syncedString("registration_number");
export const keySetupId = syncedString("key_setup_id");
export const keyLockId = syncedString("key_lock_id");
export const keyEncoderProfile = syncedString("key_encoder_profile");
/** Bumped by every committed change; front-desk watchers wait on it. Also the room's write lock. */
export const revision = new Attribute("revision", doubleCodec).syncToAttributeStore();

const roomKeyCodec = jsonCodec<{ hotelCode: string; roomNumber: string }>({ typeName: "RoomKey" });
const registrationCodec = jsonCodec<{ hotelCode: string; roomNumber: string; registrationNumber: string }>({
  typeName: "Registration",
});

const servicesUrl = (): string => {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
};

async function post<T>(path: string, body: unknown, signal: AbortSignal, timeoutMs: number): Promise<T> {
  const response = await fetch(`${servicesUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} failed: ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Asks the property management system for the registration number, using a stable reference."
class ObtainRegistrationNumber implements Step<{ hotelCode: string; roomNumber: string }> {
  public readonly inputCodec = roomKeyCodec;
  public getStepType(): string { return "ObtainRegistrationNumber"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 };
  }
  public async execute(context: AsyncContext, input: { hotelCode: string; roomNumber: string }): Promise<StepDecision> {
    // The PMS dedupes on the reference, so retries and overlapping attempts get the same number.
    const result = await post<{ registration_number: string }>("/pms/registration-numbers", {
      reference: `pms:${context.flowId}`, hotel_code: input.hotelCode, room_number: input.roomNumber,
    }, context.cancellationSignal, 30_000);
    return goTo(new StepRef("RecordRegistration"), { ...input, registrationNumber: result.registration_number });
  }
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Saves the registration number on the room record."
class RecordRegistration implements Step<{ hotelCode: string; roomNumber: string; registrationNumber: string }> {
  public readonly inputCodec = registrationCodec;
  public getStepType(): string { return "RecordRegistration"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [revision.lock()] }; }
  public execute(context: Context, input: { hotelCode: string; roomNumber: string; registrationNumber: string }): StepDecision {
    registrationNumber.set(context, input.registrationNumber);
    revision.set(context, revision.get(context) + 1);
    return goTo(new StepRef("SetUpKeyCards"), { hotelCode: input.hotelCode, roomNumber: input.roomNumber });
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Sets up the door lock and card encoder; takes minutes and holds no lock."
class SetUpKeyCards implements Step<{ hotelCode: string; roomNumber: string }> {
  public readonly inputCodec = roomKeyCodec;
  public getStepType(): string { return "SetUpKeyCards"; }
  public getStepOptions(): StepOptions {
    // One call answers within 8 minutes; the call is silent, so the heartbeat timeout must cover it.
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 60_000, totalDurationMs: 24 * 3_600_000 },
    };
  }
  public async execute(context: AsyncContext, input: { hotelCode: string; roomNumber: string }): Promise<StepDecision> {
    const result = await post<{ setup_id: string; lock_id: string; encoder_profile: string }>("/key-cards/room-setups", {
      reference: `keys:${context.flowId}`, hotel_code: input.hotelCode, room_number: input.roomNumber,
    }, context.cancellationSignal, 9 * 60_000);
    return goTo(new StepRef("RecordKeyCards"), {
      setupId: result.setup_id, lockId: result.lock_id, encoderProfile: result.encoder_profile,
    });
  }
}

// dex:group group-id:keycards group-label:"Key cards"
// dex:explanation text:"Adds the key-card result to the room record."
class RecordKeyCards implements Step<{ setupId: string; lockId: string; encoderProfile: string }> {
  public readonly inputCodec = jsonCodec<{ setupId: string; lockId: string; encoderProfile: string }>({ typeName: "KeyCardResult" });
  public getStepType(): string { return "RecordKeyCards"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [revision.lock()] }; }
  public execute(context: Context, input: { setupId: string; lockId: string; encoderProfile: string }): StepDecision {
    keySetupId.set(context, input.setupId);
    keyLockId.set(context, input.lockId);
    keyEncoderProfile.set(context, input.encoderProfile);
    revision.set(context, revision.get(context) + 1);
    return deadEnd(); // the room's record stays open for changes
  }
}

const detailsCodec = jsonCodec<RoomDetails>({ typeName: "RoomDetails" });

/** One long-lived Flow per room; Flow ID = room:<hotel>:<room>. */
export class RoomFlow implements Flow<RoomDetails> {
  private readonly obtainRegistrationNumber = new ObtainRegistrationNumber();
  private readonly recordRegistration = new RecordRegistration();
  private readonly setUpKeyCards = new SetUpKeyCards();
  private readonly recordKeyCards = new RecordKeyCards();

  public getFlowType(): string { return "RoomFlow"; }

  public getSteps(): StepList<RoomDetails> {
    // The start Step takes the Flow input; adapt it with a thin entry Step.
    return StepList.startStep(new BeginRoom()).otherSteps(
      this.obtainRegistrationNumber, this.recordRegistration, this.setUpKeyCards, this.recordKeyCards,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [hotelCode, roomNumber, status, rateClass, housekeepingNotes, lastCleanedAt,
        registrationNumber, keySetupId, keyLockId, keyEncoderProfile, revision],
    };
  }

  /** Apply a change. Fails with a lock conflict when another change is in flight: the caller tries again. */
  public changeRoom(context: Context, change: RoomChange): RPCResult<number> {
    const now = new Date().toISOString();
    if (change.status !== undefined) {
      if (!ROOM_STATUSES.includes(change.status)) throw new Error(`invalid status ${change.status}`);
      const previous = status.get(context);
      status.set(context, change.status);
      // A room that becomes clean and vacant has just been cleaned, unless the caller says when.
      if (change.status === "clean_vacant" && previous !== "clean_vacant" && change.lastCleanedAt === undefined) {
        lastCleanedAt.set(context, now);
      }
    }
    if (change.rateClass !== undefined) rateClass.set(context, change.rateClass);
    if (change.housekeepingNotes !== undefined) housekeepingNotes.set(context, change.housekeepingNotes);
    if (change.lastCleanedAt !== undefined) lastCleanedAt.set(context, change.lastCleanedAt);
    const next = revision.get(context) + 1;
    revision.set(context, next);
    return { output: next };
  }
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Starts the registration of the room from its saved details."
class BeginRoom implements Step<RoomDetails> {
  public readonly inputCodec = detailsCodec;
  public getStepType(): string { return "BeginRoom"; }
  public execute(_context: Context, input: RoomDetails): StepDecision {
    return goTo(new StepRef("ObtainRegistrationNumber"), { hotelCode: input.hotelCode, roomNumber: input.roomNumber });
  }
}

declareRPCMethod(RoomFlow, "changeRoom", {
  inputCodec: jsonCodec<RoomChange>({ typeName: "RoomChange" }),
  outputCodec: doubleCodec,
  lockAttributes: [revision.lock()],
});

export { AttributeMatch };

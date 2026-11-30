import {
  deadEnd, ExecuteFailure, goTo, jsonCodec, rpc, StepList,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  ALL_ATTRIBUTES, changeOutcomeCodec, housekeepingNotes, keyCardEncoderProfile, keyCardLockId,
  keyCardSetupId, keyCardState, lastCleanedAt, rateClass, registrationNumber, registrationState,
  roomChangeCodec, roomDetailsCodec, STATUSES, status, version,
  type ChangeOutcome, type RoomChange, type RoomDetails,
} from "./model.js";
import type { Services } from "./services.js";

// Every writer of a room (people, and the registration / key-card steps) holds the `version`
// lock while it commits, so changes are serialised and never overwrite one another.
// A Step queues for the lock; an RPC that finds it held fails at once with RpcLockConflictError.
const bump = (context: Context): bigint => {
  const next = version.get(context) + 1n;
  version.set(context, next);
  return next;
};

interface Registered { readonly details: RoomDetails; readonly registrationNumber: string }
interface KeyCardResult { readonly details: RoomDetails; readonly setupId: string; readonly lockId: string; readonly encoderProfile: string }

const registeredCodec = jsonCodec<Registered>({ typeName: "Registered", decode: (v) => v as Registered });
const keyCardResultCodec = jsonCodec<KeyCardResult>({ typeName: "KeyCardResult", decode: (v) => v as KeyCardResult });

const flowIdOf = (context: Context) => context.flowId;
const signalWithTimeout = (context: Context, ms: number) =>
  AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(ms)]);

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Asks the property management system for the room's registration number."
class ObtainRegistrationNumber implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "ObtainRegistrationNumber"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, heartbeatTimeoutMs: 60_000, executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 15_000 } };
  }
  public async execute(context: AsyncContext, details: RoomDetails): Promise<StepDecision> {
    // Same reference on every attempt / run of this room: the PMS returns the same number.
    const reply = await this.services.registrationNumber(
      `registration:${flowIdOf(context)}`, details.hotelCode, details.roomNumber, signalWithTimeout(context, 20_000));
    return goTo(RecordRegistration, { details, registrationNumber: reply.registration_number });
  }
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Saves the registration number on the room so registration can answer."
class RecordRegistration implements Step<Registered> {
  public readonly inputCodec = registeredCodec;
  public getStepType(): string { return "RecordRegistration"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [version.lock()] }; }
  public execute(context: Context, input: Registered): StepDecision {
    registrationNumber.set(context, input.registrationNumber);
    registrationState.set(context, "registered");
    bump(context);
    return goTo(SetupKeyCards, input.details);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Sets up the door lock and card encoder, which takes several minutes."
class SetupKeyCards implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "SetupKeyCards"; }
  public getStepOptions(): StepOptions {
    return {
      // One call answers within 8 minutes; the call is silent, so the heartbeat timeout covers it too.
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 11 * 60_000,
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 60_000, totalDurationMs: 4 * 3_600_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordKeyCardFailure),
    };
  }
  public async execute(context: AsyncContext, details: RoomDetails): Promise<StepDecision> {
    // The key-card system treats the same reference as one setup, so retries never set up twice.
    const reply = await this.services.keyCardSetup(
      `key-cards:${flowIdOf(context)}`, details.hotelCode, details.roomNumber, signalWithTimeout(context, 9 * 60_000 + 30_000));
    return goTo(RecordKeyCards, { details, setupId: reply.setup_id, lockId: reply.lock_id, encoderProfile: reply.encoder_profile });
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Adds the key-card result to the room."
class RecordKeyCards implements Step<KeyCardResult> {
  public readonly inputCodec = keyCardResultCodec;
  public getStepType(): string { return "RecordKeyCards"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [version.lock()] }; }
  public execute(context: Context, input: KeyCardResult): StepDecision {
    keyCardSetupId.set(context, input.setupId);
    keyCardLockId.set(context, input.lockId);
    keyCardEncoderProfile.set(context, input.encoderProfile);
    keyCardState.set(context, "ready");
    bump(context);
    return deadEnd();
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Marks key-card setup as failed after retries ran out so people can see it."
class RecordKeyCardFailure implements Step<RoomDetails> {
  public readonly inputCodec = roomDetailsCodec;
  public getStepType(): string { return "RecordKeyCardFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [version.lock()] }; }
  public execute(context: Context, _details: RoomDetails): StepDecision {
    keyCardState.set(context, "failed");
    bump(context);
    return deadEnd();
  }
}

/** One long-lived Flow per room; Flow ID `room@<hotel>@<room>`. It never closes on its own. */
export class RoomFlow implements Flow<RoomDetails> {
  private readonly obtainRegistrationNumber: ObtainRegistrationNumber;
  private readonly recordRegistration = new RecordRegistration();
  private readonly setupKeyCards: SetupKeyCards;
  private readonly recordKeyCards = new RecordKeyCards();
  private readonly recordKeyCardFailure = new RecordKeyCardFailure();

  public constructor(services: Services) {
    this.obtainRegistrationNumber = new ObtainRegistrationNumber(services);
    this.setupKeyCards = new SetupKeyCards(services);
  }

  public getFlowType(): string { return "RoomFlow"; }

  public getSteps(): StepList<RoomDetails> {
    return StepList.startStep(this.obtainRegistrationNumber).otherSteps(
      this.recordRegistration, this.setupKeyCards, this.recordKeyCards, this.recordKeyCardFailure);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [...ALL_ATTRIBUTES] };
  }

  /** The only write path for people. Holds the room's lock; fails fast with a lock conflict when busy. */
  @rpc({ inputCodec: roomChangeCodec, outputCodec: changeOutcomeCodec, lockAttributes: [version.lock()] })
  public changeRoom(context: Context, change: RoomChange): RPCResult<ChangeOutcome> {
    const current = version.get(context);
    const refuse = (reason: "not_registered" | "stale" | "invalid" | "occupied", detail: string): RPCResult<ChangeOutcome> =>
      ({ output: { ok: false, reason, detail, version: Number(current) } });

    if (registrationState.get(context) !== "registered") return refuse("not_registered", "room registration is not finished");
    if (change.expectedVersion !== undefined && BigInt(change.expectedVersion) !== current) {
      return refuse("stale", `room is at version ${current}, you saw ${change.expectedVersion}`);
    }
    if (change.status !== undefined && !(STATUSES as readonly string[]).includes(change.status)) {
      return refuse("invalid", `unknown status ${String(change.status)}`);
    }
    if (change.rateClass !== undefined && (typeof change.rateClass !== "string" || change.rateClass.trim() === "")) {
      return refuse("invalid", "rateClass must be a non-empty string");
    }
    for (const text of [change.setNotes, change.appendNote, change.cleanedAt]) {
      if (text !== undefined && typeof text !== "string") return refuse("invalid", "notes and times must be strings");
    }
    if (change.cleanedAt !== undefined && Number.isNaN(Date.parse(change.cleanedAt))) {
      return refuse("invalid", "cleanedAt must be a timestamp");
    }
    let nextStatus = change.status;
    if (change.markCleaned) {
      if ((nextStatus ?? status.get(context)) === "occupied") return refuse("occupied", "an occupied room cannot be marked cleaned");
      nextStatus = "clean_vacant";
      lastCleanedAt.set(context, change.cleanedAt ?? new Date().toISOString());
    } else if (change.cleanedAt !== undefined) {
      lastCleanedAt.set(context, change.cleanedAt);
    }
    if (nextStatus !== undefined) status.set(context, nextStatus);
    if (change.rateClass !== undefined) rateClass.set(context, change.rateClass.trim());
    if (change.setNotes !== undefined) housekeepingNotes.set(context, change.setNotes);
    if (change.appendNote !== undefined && change.appendNote !== "") {
      const existing = housekeepingNotes.get(context) ?? "";
      housekeepingNotes.set(context, existing === "" ? change.appendNote : `${existing}\n${change.appendNote}`);
    }
    return { output: { ok: true, version: Number(bump(context)) } };
  }
}

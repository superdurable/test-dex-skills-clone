import {
  Attribute, ExecuteFailure, StepList, Timer, Wait, deadEnd, goTo, int64Codec,
  jsonCodec, rpc, stringCodec, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  registrationCodec, updateCodec,
  type KeyCardSetup, type Room, type RoomSnapshot, type RoomUpdate,
} from "./room.js";
import type { RoomServices } from "./services.js";

const registration = new Attribute("registration", registrationCodec);
const room = new Attribute("state", jsonCodec<Room>()).syncToAttributeStore();
const revision = new Attribute("revision", int64Codec).syncToAttributeStore();

function writeRoom(context: Context, state: Room): bigint {
  const nextRevision = revision.get(context) + 1n;
  room.set(context, state);
  revision.set(context, nextRevision);
  return nextRevision;
}

function originalRegistration(context: Context) {
  const details = registration.get(context);
  if (!details) throw new Error("Missing original room registration");
  return details;
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Ask the PMS for a registration number using the room's stable reference."
class RequestRegistrationNumber implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: RoomServices) {}

  getStepType() { return "RequestRegistrationNumber"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 30_000, totalDurationMs: 120_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryProvisioning),
    };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const number = await this.services.registrationNumber(
      originalRegistration(context), `pms:${context.flowId}`, context.cancellationSignal,
    );
    return goTo(SaveRegistration, number);
  }
}

// dex:group group-id:registration group-label:"Registration"
// dex:explanation text:"Commit the registered room and schedule key-card setup."
class SaveRegistration implements Step<string> {
  readonly inputCodec = stringCodec;

  getStepType() { return "SaveRegistration"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [room.lock()] };
  }

  execute(context: Context, registrationNumber: string): StepDecision {
    writeRoom(context, { ...originalRegistration(context), registrationNumber, keyCardSetup: null });
    return goTo(SetupKeyCards, undefined);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Set up the room's key cards using the room's stable reference."
class SetupKeyCards implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: RoomServices) {}

  getStepType() { return "SetupKeyCards"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 510_000,
      heartbeatTimeoutMs: 505_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 30_000, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryProvisioning),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const result = await this.services.setupKeyCards(
      originalRegistration(context), `keys:${context.flowId}`, context.cancellationSignal,
    );
    return goTo(SaveKeyCards, result);
  }
}

// dex:group group-id:key-cards group-label:"Key cards"
// dex:explanation text:"Merge the key-card result into the latest committed room."
class SaveKeyCards implements Step<KeyCardSetup> {
  readonly inputCodec = jsonCodec<KeyCardSetup>();

  getStepType() { return "SaveKeyCards"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [room.lock()] };
  }

  execute(context: Context, keyCardSetup: KeyCardSetup): StepDecision {
    const state = room.get(context);
    if (!state) throw new Error("Room must be saved before key-card setup");
    writeRoom(context, { ...state, keyCardSetup });
    return deadEnd();
  }
}

// dex:group group-id:recovery group-label:"Provider recovery"
// dex:explanation text:"Wait before retrying the unfinished provider operation after retries are exhausted."
class RetryProvisioning implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType() { return "RetryProvisioning"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  execute(context: Context): StepDecision {
    const state = room.get(context);
    if (!state) return goTo(RequestRegistrationNumber, undefined);
    if (!state.keyCardSetup) return goTo(SetupKeyCards, undefined);
    return deadEnd();
  }
}

type UpdateResult = { kind: "applied"; room: RoomSnapshot } |
  { kind: "pending" | "stale" };

export class RoomFlow implements Flow<void> {
  readonly registration = registration;
  readonly room = room;
  readonly revision = revision;
  private readonly requestRegistrationNumber: RequestRegistrationNumber;
  private readonly setupKeyCards: SetupKeyCards;
  private readonly saveRegistration = new SaveRegistration();
  private readonly saveKeyCards = new SaveKeyCards();
  private readonly retryProvisioning = new RetryProvisioning();

  constructor(services: RoomServices) {
    this.requestRegistrationNumber = new RequestRegistrationNumber(services);
    this.setupKeyCards = new SetupKeyCards(services);
  }

  getFlowType() { return "RoomFlow"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.requestRegistrationNumber).otherSteps(
      this.saveRegistration, this.setupKeyCards, this.saveKeyCards, this.retryProvisioning,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [this.registration, this.room, this.revision] };
  }

  @rpc({
    name: "UpdateRoom",
    inputCodec: updateCodec,
    outputCodec: jsonCodec<UpdateResult>(),
    lockAttributes: [room.lock()],
  })
  updateRoom(context: Context, update: RoomUpdate): RPCResult<UpdateResult> {
    const state = room.get(context);
    if (!state) return { output: { kind: "pending" } };
    if (revision.get(context).toString() !== update.expectedRevision) {
      return { output: { kind: "stale" } };
    }
    const updated = { ...state, ...update.changes };
    const nextRevision = writeRoom(context, updated);
    return { output: { kind: "applied", room: { ...updated, revision: nextRevision.toString() } } };
  }
}

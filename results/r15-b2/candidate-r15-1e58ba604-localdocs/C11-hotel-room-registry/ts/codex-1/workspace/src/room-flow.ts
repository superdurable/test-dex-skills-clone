import {
  Attribute, ExecuteFailure, StepList, Timer, Wait, deadEnd, goTo,
  int64Codec, jsonCodec, rpc, stringCodec,
  type Context, type Flow, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  parseRegistration, parseRoomEdit,
  type KeyCardSetup, type Registration, type RoomEdit, type RoomState,
} from "./room.js";
import { HotelServices } from "./services.js";

const registrationCodec = jsonCodec<Registration>({ typeName: "Registration", decode: parseRegistration });
const editCodec = jsonCodec<RoomEdit>({ typeName: "RoomEdit", decode: parseRoomEdit });

export const originalRegistration = new Attribute("original_registration", stringCodec);
export const roomState = new Attribute<RoomState>("state", jsonCodec<RoomState>()).syncToAttributeStore();
export const revision = new Attribute("revision", int64Codec);
const roomLocks = [roomState.lock()];

function save(context: Context, state: RoomState): void {
  roomState.set(context, state);
  revision.set(context, BigInt(state.revision));
}

// dex:group group-id:registration group-label:"Room registration"
// dex:explanation text:"Obtain the PMS registration number and commit the room before scheduling key-card setup."
class RegisterWithPms implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  constructor(private readonly services: HotelServices) {}

  getStepType(): string { return "RegisterWithPms"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 20_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RetryRegistration),
    };
  }

  async execute(context: Context, input: Registration): Promise<StepDecision> {
    const registrationNumber = await this.services.registerRoom(
      input, `pms:${context.flowId}`, context.cancellationSignal,
    );
    // No other writer can create roomState. Staff edits require an existing state.
    save(context, { ...input, registrationNumber, keyCardSetup: null, revision: 1 });
    return goTo(SetupKeyCards, input);
  }
}

// dex:group group-id:registration group-label:"Room registration"
// dex:explanation text:"Back off durably before retrying registration with the same PMS reference."
class RetryRegistration implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  getStepType(): string { return "RetryRegistration"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(_context: Context, input: Registration): StepDecision {
    return goTo(RegisterWithPms, input);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Set up key cards in the background using a stable provider reference."
class SetupKeyCards implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  constructor(private readonly services: HotelServices) {}

  getStepType(): string { return "SetupKeyCards"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 8 * 60_000 + 30_000,
      heartbeatTimeoutMs: 8 * 60_000 + 30_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RetryKeyCardSetup),
    };
  }

  async execute(context: Context, input: Registration): Promise<StepDecision> {
    const result = await this.services.setupKeyCards(
      input, `key-cards:${context.flowId}`, context.cancellationSignal,
    );
    return goTo(SaveKeyCardSetup, result);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Back off durably before retrying with the same key-card reference."
class RetryKeyCardSetup implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  getStepType(): string { return "RetryKeyCardSetup"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(_context: Context, input: Registration): StepDecision {
    return goTo(SetupKeyCards, input);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Merge the setup result into the current room under its write lock."
class SaveKeyCardSetup implements Step<KeyCardSetup> {
  getStepType(): string { return "SaveKeyCardSetup"; }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10_000, executeLockAttributes: roomLocks };
  }

  execute(context: Context, result: KeyCardSetup): StepDecision {
    const current = roomState.get(context);
    if (!current) throw new Error("Key-card setup requires a registered room.");
    save(context, { ...current, keyCardSetup: result, revision: current.revision + 1 });
    return deadEnd();
  }
}

export type EditResult =
  | { kind: "updated"; room: RoomState }
  | { kind: "stale"; revision: number }
  | { kind: "pending" };

export class RoomFlow implements Flow<Registration> {
  private readonly registerWithPms: RegisterWithPms;
  private readonly setupKeyCards: SetupKeyCards;
  private readonly retryRegistration = new RetryRegistration();
  private readonly retryKeyCardSetup = new RetryKeyCardSetup();
  private readonly saveKeyCardSetup = new SaveKeyCardSetup();

  constructor(services: HotelServices) {
    this.registerWithPms = new RegisterWithPms(services);
    this.setupKeyCards = new SetupKeyCards(services);
  }

  getFlowType(): string { return "HotelRoom"; }

  getSteps(): StepList<Registration> {
    return StepList.startStep(this.registerWithPms).otherSteps(
      this.retryRegistration, this.setupKeyCards, this.retryKeyCardSetup, this.saveKeyCardSetup,
    );
  }

  getPersistenceSchema() {
    return { attributes: [originalRegistration, roomState, revision] };
  }

  @rpc({ inputCodec: editCodec, lockAttributes: roomLocks })
  updateRoom(context: Context, edit: RoomEdit): RPCResult<EditResult> {
    const current = roomState.get(context);
    if (!current) return { output: { kind: "pending" } };
    if (current.revision !== edit.expectedRevision) {
      return { output: { kind: "stale", revision: current.revision } };
    }
    const room = { ...current, ...edit.changes, revision: current.revision + 1 };
    save(context, room);
    return { output: { kind: "updated", room } };
  }
}

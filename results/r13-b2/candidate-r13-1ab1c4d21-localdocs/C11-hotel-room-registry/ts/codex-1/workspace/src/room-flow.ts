import {
  Attribute, type Context, ExecuteFailure, type Flow, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision, StepList, type StepOptions,
  Timer, Wait, deadEnd, doubleCodec, goTo, jsonCodec, rpc, voidCodec,
} from "@superdurable/dex";
import {
  type KeyCardSetup, type Registration, type RoomEdit, type RoomState,
  editCodec, registrationCodec,
} from "./room.js";
import type { HotelServices } from "./services.js";

export const registrationDetails = new Attribute("registration_details", registrationCodec);
export const roomState = new Attribute("state", jsonCodec<RoomState>()).syncToAttributeStore();
export const roomRevision = new Attribute("revision", doubleCodec);
const roomLock = roomState.lock();

function saveRoom(context: Context, state: RoomState): void {
  roomState.set(context, state);
  roomRevision.set(context, state.revision);
}

// dex:group group-id:registration group-label:"Register room"
// dex:explanation text:"Save the room with its PMS registration number and schedule key-card setup."
class RegisterRoom implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: HotelServices) {}

  getStepType(): string { return "RegisterRoom"; }

  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 4, totalDurationMs: 75_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryRegistration),
    };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const details = registrationDetails.get(context);
    if (!details) throw new Error("Room registration details are missing");
    const number = await this.services.requestRegistrationNumber(
      details, `${context.flowId}:pms`, context.cancellationSignal,
    );
    saveRoom(context, { ...details, registration_number: number, key_card_setup: null, revision: 1 });
    return goTo(SetupKeyCards, details);
  }
}

// dex:group group-id:registration group-label:"Register room"
// dex:explanation text:"Wait before resuming registration after the PMS retry budget is exhausted."
class RetryRegistration implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RetryRegistration"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(): StepDecision {
    return goTo(RegisterRoom, undefined);
  }
}

// dex:group group-id:key-cards group-label:"Set up key cards"
// dex:explanation text:"Set up the room's key cards with a stable provider reference."
class SetupKeyCards implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  constructor(private readonly services: HotelServices) {}

  getStepType(): string { return "SetupKeyCards"; }

  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      executeMethodTimeoutMs: 9 * 60_000,
      heartbeatTimeoutMs: 9 * 60_000,
      executeRetry: { maximumAttempts: 4, totalDurationMs: 40 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryKeyCards),
    };
  }

  async execute(context: Context, details: Registration): Promise<StepDecision> {
    const setup = await this.services.setupKeyCards(
      details, `${context.flowId}:keys`, context.cancellationSignal,
    );
    return goTo(SaveKeyCards, setup);
  }
}

// dex:group group-id:key-cards group-label:"Set up key cards"
// dex:explanation text:"Wait before resuming key-card setup after its retry budget is exhausted."
class RetryKeyCards implements Step<Registration> {
  readonly inputCodec = registrationCodec;

  getStepType(): string { return "RetryKeyCards"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(_context: Context, details: Registration): StepDecision {
    return goTo(SetupKeyCards, details);
  }
}

// dex:group group-id:key-cards group-label:"Set up key cards"
// dex:explanation text:"Add the key-card result to the latest room state while holding the room lock."
class SaveKeyCards implements Step<KeyCardSetup> {
  getStepType(): string { return "SaveKeyCards"; }

  getStepOptions(): StepOptions {
    return { executeDurability: "sync", executeLockAttributes: [roomLock] };
  }

  execute(context: Context, setup: KeyCardSetup): StepDecision {
    const current = roomState.get(context);
    saveRoom(context, { ...current, key_card_setup: setup, revision: current.revision + 1 });
    return deadEnd();
  }
}

type EditResult =
  | { outcome: "saved"; state: RoomState }
  | { outcome: "stale"; current_revision: number }
  | { outcome: "registering" };

export class HotelRoom implements Flow<void> {
  private readonly registerRoom: RegisterRoom;
  private readonly retryRegistration = new RetryRegistration();
  private readonly setupKeyCards: SetupKeyCards;
  private readonly retryKeyCards = new RetryKeyCards();
  private readonly saveKeyCards = new SaveKeyCards();

  constructor(services: HotelServices) {
    this.registerRoom = new RegisterRoom(services);
    this.setupKeyCards = new SetupKeyCards(services);
  }

  getFlowType(): string { return "HotelRoom"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.registerRoom).otherSteps(
      this.retryRegistration, this.setupKeyCards, this.retryKeyCards, this.saveKeyCards,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [registrationDetails, roomState, roomRevision] };
  }

  @rpc({ inputCodec: editCodec, lockAttributes: [roomLock] })
  editRoom(context: Context, edit: RoomEdit): RPCResult<EditResult> {
    const current = roomState.get(context);
    if (!current) return { output: { outcome: "registering" } };
    if (current.revision !== edit.expected_revision) {
      return { output: { outcome: "stale", current_revision: current.revision } };
    }
    const state = { ...current, ...edit.patch, revision: current.revision + 1 };
    saveRoom(context, state);
    return { output: { outcome: "saved", state } };
  }
}

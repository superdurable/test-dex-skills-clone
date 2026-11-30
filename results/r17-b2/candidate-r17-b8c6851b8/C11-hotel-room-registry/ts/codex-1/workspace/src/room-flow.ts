import {
  Attribute, ExecuteFailure, StepList, Timer, Wait, deadEnd, declareRPCMethod, forceFail, goTo,
  int64Codec, jsonCodec, stringCodec, voidCodec, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  editRoomCodec, registrationCodec, type EditRoom, type KeyCardSetup, type RoomSnapshot, type RoomState,
} from "./model.js";
import type { RoomServices } from "./services.js";

export const registrationRequest = new Attribute("registration_request", registrationCodec);
export const roomRevision = new Attribute("revision", int64Codec)
  .plaintext().syncToAttributeStore().writesRequireLock();
export const roomState = new Attribute("state", jsonCodec<RoomState>({ typeName: "RoomState" }))
  .plaintext().syncToAttributeStore().writesRequireAttributeLock(roomRevision);

const keyCardSetupCodec = jsonCodec<KeyCardSetup>({ typeName: "KeyCardSetup" });

type EditResult =
  | { kind: "pending" }
  | { kind: "conflict"; revision: number }
  | { kind: "updated"; room: RoomSnapshot };

function saveRoom(context: Context, state: RoomState): RoomSnapshot {
  const revision = roomRevision.get(context) + 1n;
  roomState.set(context, state);
  roomRevision.set(context, revision);
  return { ...state, revision: Number(revision) };
}

// dex:group group-id:registration group-label:"Room registration"
// dex:explanation text:"Request the room's registration number from the hotel PMS."
class RequestRegistrationNumber implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: RoomServices) {}

  getStepType(): string { return "RequestRegistrationNumber"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 120_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryRegistrationNumber),
    };
  }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const request = registrationRequest.get(context);
    if (!request) return forceFail("Registration details are missing");
    const registrationNumber = await this.services.registrationNumber(
      request, `${context.flowId}:pms`, context.cancellationSignal,
    );
    return goTo(SaveRegistration, registrationNumber);
  }
}

// dex:group group-id:registration group-label:"Room registration"
// dex:explanation text:"Wait before requesting the same registration number again."
class RetryRegistrationNumber implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RetryRegistrationNumber"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(): StepDecision {
    return goTo(RequestRegistrationNumber, undefined);
  }
}

// dex:group group-id:registration group-label:"Room registration"
// dex:explanation text:"Make the room available and schedule key-card setup in the same commit."
class SaveRegistration implements Step<string> {
  readonly inputCodec = stringCodec;

  getStepType(): string { return "SaveRegistration"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [roomRevision.lock()] };
  }

  execute(context: Context, registrationNumber: string): StepDecision {
    const request = registrationRequest.get(context);
    saveRoom(context, { ...request, registrationNumber, keyCardStatus: "pending", keyCardSetup: null });
    return goTo(SetUpKeyCards, undefined);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Wait for the provider to set up the room's lock and encoder."
class SetUpKeyCards implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: RoomServices) {}

  getStepType(): string { return "SetUpKeyCards"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 55 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryKeyCards),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const request = registrationRequest.get(context);
    const setup = await this.services.setupKeyCards(
      request, `${context.flowId}:key-cards`, context.cancellationSignal,
    );
    return goTo(SaveKeyCardSetup, setup);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Wait before asking the provider to resume the same room setup."
class RetryKeyCards implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RetryKeyCards"; }

  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }

  execute(): StepDecision {
    return goTo(SetUpKeyCards, undefined);
  }
}

// dex:group group-id:key-cards group-label:"Key-card setup"
// dex:explanation text:"Add the lock and encoder information to the latest room state."
class SaveKeyCardSetup implements Step<KeyCardSetup> {
  readonly inputCodec = keyCardSetupCodec;

  getStepType(): string { return "SaveKeyCardSetup"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [roomRevision.lock()] };
  }

  execute(context: Context, setup: KeyCardSetup): StepDecision {
    const state = roomState.get(context);
    saveRoom(context, { ...state, keyCardStatus: "ready", keyCardSetup: setup });
    return deadEnd();
  }
}

export class RoomFlow implements Flow<void> {
  private readonly requestRegistrationNumber: RequestRegistrationNumber;
  private readonly retryRegistrationNumber = new RetryRegistrationNumber();
  private readonly saveRegistration = new SaveRegistration();
  private readonly setUpKeyCards: SetUpKeyCards;
  private readonly retryKeyCards = new RetryKeyCards();
  private readonly saveKeyCardSetup = new SaveKeyCardSetup();

  constructor(services: RoomServices) {
    this.requestRegistrationNumber = new RequestRegistrationNumber(services);
    this.setUpKeyCards = new SetUpKeyCards(services);
  }

  getFlowType(): string { return "RoomFlow"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.requestRegistrationNumber).otherSteps(
      this.retryRegistrationNumber, this.saveRegistration, this.setUpKeyCards,
      this.retryKeyCards, this.saveKeyCardSetup,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [registrationRequest, roomState, roomRevision] };
  }

  editRoom(context: Context, edit: EditRoom): RPCResult<EditResult> {
    const state = roomState.get(context);
    if (!state) return { output: { kind: "pending" } };
    const revision = roomRevision.get(context);
    if (BigInt(edit.expectedRevision) !== revision) {
      return { output: { kind: "conflict", revision: Number(revision) } };
    }
    const room = saveRoom(context, { ...state, ...edit.changes });
    return { output: { kind: "updated", room } };
  }
}

declareRPCMethod(RoomFlow, "editRoom", {
  inputCodec: editRoomCodec,
  outputCodec: jsonCodec<EditResult>({ typeName: "EditResult" }),
  lockAttributes: [roomRevision.lock()],
});

import {
  Attribute, AttributeMap, Channel, StepList, Wait, booleanCodec,
  declareRPCMethod, forceComplete, jsonCodec, stringCodec, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  normalizeCard, parseMemberUpdate, parseRegistration,
  type CheckIn, type Member, type MemberUpdate, type Registration, type RegistrationResult, type UpdateResult,
} from "./domain.js";

export const PAGE_SIZE = 100;
export const ACTIVE_CHUNK = "active";
export type GymPhase = "open" | "closed";
export interface LogHead {
  readonly count: number;
  readonly lastTimeMs: number;
}
export type StoredCheckIn = readonly [cardNumber: string, timeMs: number];

export const gymPhase = new Attribute("gymPhase", stringCodec);
export const members = new AttributeMap("members", jsonCodec<Member>());
export const logHead = new Attribute("logHead", jsonCodec<LogHead>());
export const logChunks = new AttributeMap("logChunks", jsonCodec<readonly StoredCheckIn[]>());
const gymDeparture = new Channel("gymDeparture", booleanCodec);

export function chunkIndex(sequence: number): number {
  return Math.floor((sequence - 1) / PAGE_SIZE);
}

export function checkInAt(sequence: number, entry: StoredCheckIn): CheckIn {
  return { sequence, cardNumber: entry[0], checkedInAt: new Date(entry[1]).toISOString() };
}

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Keep the directory and check-in log open until the gym leaves the chain."
class AwaitGymDeparture implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "AwaitGymDeparture";
  }

  waitFor(): Wait {
    return Wait.until(gymDeparture.forOne());
  }

  execute(context: Context, _input: void): StepDecision {
    gymPhase.set(context, "closed");
    return forceComplete();
  }
}

export class GymFlow implements Flow<void> {
  private readonly awaitGymDeparture = new AwaitGymDeparture();

  getFlowType(): string {
    return "GymFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.awaitGymDeparture);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gymPhase, members, logHead, logChunks], channels: [gymDeparture] };
  }

  requestDeparture(context: Context): void {
    gymDeparture.publish(context, true);
  }

  registerMember(context: Context, input: Registration): RPCResult<RegistrationResult> {
    const existing = members.get(context, input.cardNumber);
    if (existing !== undefined) {
      return { output: { kind: "alreadyRegistered", member: existing } };
    }
    const member: Member = { ...input, version: 1 };
    members.set(context, input.cardNumber, member);
    return { output: { kind: "registered", member } };
  }

  updateMember(context: Context, input: MemberUpdate): RPCResult<UpdateResult> {
    const current = members.get(context, input.cardNumber);
    if (current === undefined) {
      return { output: { kind: "memberNotFound" } };
    }
    if (current.version !== input.expectedVersion) {
      return { output: { kind: "versionConflict", current } };
    }
    const member: Member = { ...current, ...input.patch, version: current.version + 1 };
    members.set(context, input.cardNumber, member);
    return { output: { kind: "updated", member } };
  }

  recordCheckIn(context: Context, input: { cardNumber: string }): RPCResult<CheckIn> {
    const cardNumber = normalizeCard(input.cardNumber);
    const head = logHead.get(context);
    const sequence = head.count + 1;
    const entry: StoredCheckIn = [cardNumber, Math.max(Date.now(), head.lastTimeMs)];
    const chunk = [...(logChunks.get(context, ACTIVE_CHUNK) ?? []), entry];

    if (chunk.length === PAGE_SIZE) {
      logChunks.set(context, String(chunkIndex(sequence)), chunk);
      logChunks.delete(context, ACTIVE_CHUNK);
    } else {
      logChunks.set(context, ACTIVE_CHUNK, chunk);
    }
    logHead.set(context, { count: sequence, lastTimeMs: entry[1] });
    return { output: checkInAt(sequence, entry) };
  }
}

declareRPCMethod(GymFlow, "requestDeparture", { isTransactional: true });
declareRPCMethod(GymFlow, "registerMember", {
  inputCodec: jsonCodec<Registration>({ decode: parseRegistration }),
  isTransactional: true,
  lockWaitMs: 1_000,
});
declareRPCMethod(GymFlow, "updateMember", {
  inputCodec: jsonCodec<MemberUpdate>({ decode: parseMemberUpdate }),
  isTransactional: true,
  lockWaitMs: 1_000,
});
declareRPCMethod(GymFlow, "recordCheckIn", {
  lockAttributes: [logHead.lock()],
  lockWaitMs: 1_000,
  loadAttributeMapInstances: [logChunks.load(ACTIVE_CHUNK)],
});

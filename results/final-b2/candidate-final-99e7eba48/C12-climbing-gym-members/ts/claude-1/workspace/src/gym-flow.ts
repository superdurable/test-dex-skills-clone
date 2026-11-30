import {
  Attribute, AttributeMap, Channel, StepList, Wait, goTo, jsonCodec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  CHECK_IN_PAGE_SIZE, CURRENT_CHUNK, archiveToken, canonicalCardNumber, isIsoTimestamp,
  validateMemberFields, type CheckIn, type CheckInChunk, type LogState, type Member,
  type MemberBucket, type MemberChanges,
} from "./model.js";

export interface GymInput {
  readonly gymId: string;
  readonly gymName: string;
}

export interface RegisterMemberInput {
  readonly bucket: string; // chosen by the controller from the canonical card number
  readonly member: Member;
}
export interface UpdateMemberInput {
  readonly bucket: string;
  readonly cardNumber: string; // canonical
  readonly changes: MemberChanges;
}
export interface MemberOutcome {
  readonly outcome: "created" | "updated" | "already-exists" | "not-found" | "invalid";
  readonly member?: Member;
  readonly reason?: string;
}
export interface CheckInOutcome {
  readonly outcome: "accepted" | "invalid";
  readonly reason?: string;
}

// ---- persisted schema (names are stable for open gyms) ----
export const gymInfo = new Attribute("gym-info", jsonCodec<GymInput>());
/** Hash-partitioned member directory: one instance per partition. */
export const members = new AttributeMap("members", jsonCodec<MemberBucket>());
/** Sequentially chunked check-in log: "current" plus immutable archived chunks. */
export const logChunks = new AttributeMap("check-in-chunks", jsonCodec<CheckInChunk>());
export const logState = new Attribute("check-in-log-state", jsonCodec<LogState>());
/** Check-ins are queued by an RPC and appended by a single consumer Step. */
export const pendingCheckIns = new Channel("pending-check-ins", jsonCodec<CheckIn>());

// dex:group group-id:log group-label:"Check-in log"
// dex:explanation text:"Appends queued check-ins to the gym's chunked log, archiving each full chunk."
class AppendCheckIns implements Step<void> {
  public getStepType(): string {
    return "AppendCheckIns";
  }

  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [logState.lock(), logChunks.lock(CURRENT_CHUNK)],
      executeLoadAttributeMapInstances: [logChunks.load(CURRENT_CHUNK)],
    };
  }

  public waitFor(_context: Context): Wait {
    return Wait.until(pendingCheckIns.range(1, CHECK_IN_PAGE_SIZE));
  }

  public execute(context: Context): StepDecision {
    let state: LogState = logState.get(context) ?? { nextSequence: 0, archivedChunks: 0 };
    let current: readonly CheckIn[] = logChunks.get(context, CURRENT_CHUNK)?.entries ?? [];
    for (const entry of pendingCheckIns.results(context)) {
      if (current.length === CHECK_IN_PAGE_SIZE) {
        logChunks.set(context, archiveToken(state.archivedChunks), { entries: current });
        state = { nextSequence: state.nextSequence, archivedChunks: state.archivedChunks + 1 };
        current = [];
      }
      current = [...current, entry];
      state = { nextSequence: state.nextSequence + 1, archivedChunks: state.archivedChunks };
    }
    logChunks.set(context, CURRENT_CHUNK, { entries: current });
    logState.set(context, state);
    return goTo(AppendCheckIns, undefined);
  }
}

/**
 * One Flow per gym; the Flow ID is the gym's identity. Joining the chain starts it;
 * leaving closes it (and with it the directory and the log).
 */
export class GymFlow implements Flow<GymInput> {
  private readonly appendCheckIns = new AppendCheckIns();

  public getFlowType(): string {
    return "GymFlow";
  }

  public getSteps(): StepList<GymInput> {
    // The start Step input is the Flow input, so a first Step records it and hands over.
    return StepList.startStep(this.openGym).otherSteps(this.appendCheckIns);
  }

  private readonly openGym = new OpenGym();

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gymInfo, members, logChunks, logState], channels: [pendingCheckIns] };
  }

  // The caller locks and loads exactly members[bucket] through RPC invoke options.
  @rpc({ inputCodec: jsonCodec<RegisterMemberInput>(), outputCodec: jsonCodec<MemberOutcome>() })
  public registerMember(context: Context, input: RegisterMemberInput): RPCResult<MemberOutcome> {
    const problem = validateMemberFields(input.member);
    if (problem !== undefined) return { output: { outcome: "invalid", reason: problem } };
    const bucket = members.get(context, input.bucket) ?? {};
    const existing = bucket[input.member.cardNumber];
    if (existing !== undefined) return { output: { outcome: "already-exists", member: existing } };
    members.set(context, input.bucket, { ...bucket, [input.member.cardNumber]: input.member });
    return { output: { outcome: "created", member: input.member } };
  }

  @rpc({ inputCodec: jsonCodec<UpdateMemberInput>(), outputCodec: jsonCodec<MemberOutcome>() })
  public updateMember(context: Context, input: UpdateMemberInput): RPCResult<MemberOutcome> {
    const problem = validateMemberFields(input.changes);
    if (problem !== undefined) return { output: { outcome: "invalid", reason: problem } };
    const bucket = members.get(context, input.bucket) ?? {};
    const existing = bucket[input.cardNumber];
    if (existing === undefined) return { output: { outcome: "not-found" } };
    const updated: Member = {
      ...existing,
      ...(input.changes.name !== undefined && { name: input.changes.name }),
      ...(input.changes.tier !== undefined && { tier: input.changes.tier }),
      ...(input.changes.waiverSignedOn !== undefined && { waiverSignedOn: input.changes.waiverSignedOn }),
      ...(input.changes.beltCertified !== undefined && { beltCertified: input.changes.beltCertified }),
    };
    members.set(context, input.bucket, { ...bucket, [input.cardNumber]: updated });
    return { output: { outcome: "updated", member: updated } };
  }

  @rpc({ inputCodec: jsonCodec<CheckIn>(), outputCodec: jsonCodec<CheckInOutcome>() })
  public recordCheckIn(context: Context, input: CheckIn): RPCResult<CheckInOutcome> {
    let card: string;
    try {
      card = canonicalCardNumber(input.cardNumber);
    } catch (failure) {
      return { output: { outcome: "invalid", reason: (failure as Error).message } };
    }
    if (!isIsoTimestamp(input.checkedInAt)) {
      return { output: { outcome: "invalid", reason: "checkedInAt must be an ISO timestamp" } };
    }
    pendingCheckIns.publish(context, { cardNumber: card, checkedInAt: input.checkedInAt });
    return { output: { outcome: "accepted" } };
  }
}

// dex:group group-id:gym group-label:"Gym lifecycle"
// dex:explanation text:"Records the gym that joined the chain and starts the check-in log writer."
class OpenGym implements Step<GymInput> {
  public readonly inputCodec = jsonCodec<GymInput>();

  public getStepType(): string {
    return "OpenGym";
  }

  public execute(context: Context, gym: GymInput): StepDecision {
    gymInfo.set(context, gym);
    return goTo(AppendCheckIns, undefined);
  }
}

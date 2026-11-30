import {
  Attribute, AttributeMap, StepList, StepMovement, forceComplete, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

export interface MemberDetails {
  readonly name: string;
  readonly membershipTier: string;
  readonly waiverSignedOn: string;
  readonly belayCertified: boolean;
}

export interface Member extends MemberDetails {
  readonly cardNumber: string;
  readonly revision: number;
}

export interface Registration extends MemberDetails {
  readonly cardNumber: string;
}

export interface MemberUpdate {
  readonly cardNumber: string;
  readonly expectedRevision: number;
  readonly changes: Readonly<Partial<MemberDetails>>;
}

export type RegistrationResult =
  | { readonly kind: "registered"; readonly member: Member }
  | { readonly kind: "already-registered" };

export type UpdateResult =
  | { readonly kind: "updated"; readonly member: Member }
  | { readonly kind: "not-found" }
  | { readonly kind: "retry" };

export interface CheckIn {
  readonly sequence: number;
  readonly cardNumber: string;
  readonly checkedInAt: string;
}

interface LogHead {
  readonly count: number;
  readonly lastTimestampMs: number;
}

type LogRow = readonly [cardNumber: string, timestampMs: number];
type LogChunk = readonly LogRow[];

export const PAGE_SIZE = 100;
export const CURRENT_CHUNK = "current";
export const members = new AttributeMap("members", jsonCodec<Member>());
export const logHead = new Attribute("check-in-head", jsonCodec<LogHead>());
export const logChunks = new AttributeMap("check-in-chunks", jsonCodec<LogChunk>());

export function normalizeCardNumber(input: string): string {
  const key = input.replace(/\s/gu, "").toUpperCase();
  if (!/^[A-Z0-9-]{1,64}$/.test(key)) {
    throw new TypeError("Card number must contain 1–64 letters, digits or hyphens");
  }
  return key;
}

export function chunkKey(index: number): string {
  return String(index);
}

function objectInput(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected an object");
  }
  return value as Record<string, unknown>;
}

function textField(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value.trim()) > maxBytes) {
    throw new TypeError(`${label} must contain 1–${maxBytes} UTF-8 bytes`);
  }
  return value.trim();
}

function cardInput(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Card number must be a string");
  return normalizeCardNumber(value);
}

function waiverDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("Waiver date must use YYYY-MM-DD");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TypeError("Waiver date must be a valid calendar date");
  }
  return value;
}

function certification(value: unknown): boolean {
  if (typeof value !== "boolean") throw new TypeError("Belay certification must be a boolean");
  return value;
}

const registrationCodec = jsonCodec<Registration>({
  typeName: "Registration",
  decode(value) {
    const input = objectInput(value);
    return {
      cardNumber: cardInput(input.cardNumber),
      name: textField(input.name, "Name", 256),
      membershipTier: textField(input.membershipTier, "Membership tier", 64),
      waiverSignedOn: waiverDate(input.waiverSignedOn),
      belayCertified: certification(input.belayCertified),
    };
  },
});

const updateCodec = jsonCodec<MemberUpdate>({
  typeName: "MemberUpdate",
  decode(value) {
    const input = objectInput(value);
    const { expectedRevision } = input;
    if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new TypeError("Expected a positive member revision");
    }
    const patch = objectInput(input.changes);
    const changes = {
      ...("name" in patch && { name: textField(patch.name, "Name", 256) }),
      ...("membershipTier" in patch && { membershipTier: textField(patch.membershipTier, "Membership tier", 64) }),
      ...("waiverSignedOn" in patch && { waiverSignedOn: waiverDate(patch.waiverSignedOn) }),
      ...("belayCertified" in patch && { belayCertified: certification(patch.belayCertified) }),
    };
    if (Object.keys(changes).length === 0) throw new TypeError("Supply at least one member field to update");
    return { cardNumber: cardInput(input.cardNumber), expectedRevision, changes };
  },
});

const checkInCodec = jsonCodec<{ readonly cardNumber: string }>({
  typeName: "CheckInRequest",
  decode: (value) => ({ cardNumber: cardInput(objectInput(value).cardNumber) }),
});

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Close the gym's directory and check-in log together."
class CloseGym implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "CloseGym";
  }

  execute(): StepDecision {
    return forceComplete();
  }
}

export class ClimbingGym implements Flow<void> {
  private readonly closeGym = new CloseGym();

  getFlowType(): string {
    return "ClimbingGym";
  }

  getSteps(): StepList<void> {
    return StepList.withoutStartStep(this.closeGym);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [members, logHead, logChunks] };
  }

  @rpc({ inputCodec: registrationCodec, isTransactional: true })
  registerMember(context: Context, input: Registration): RPCResult<RegistrationResult> {
    if (members.get(context, input.cardNumber)) return { output: { kind: "already-registered" } };
    const member: Member = { ...input, revision: 1 };
    members.set(context, input.cardNumber, member);
    return { output: { kind: "registered", member } };
  }

  @rpc({ inputCodec: updateCodec, isTransactional: true })
  updateMember(context: Context, input: MemberUpdate): RPCResult<UpdateResult> {
    const current = members.get(context, input.cardNumber);
    if (!current) return { output: { kind: "not-found" } };
    if (current.revision !== input.expectedRevision) return { output: { kind: "retry" } };
    const member: Member = { ...current, ...input.changes, revision: current.revision + 1 };
    members.set(context, input.cardNumber, member);
    return { output: { kind: "updated", member } };
  }

  @rpc({
    inputCodec: checkInCodec,
    lockAttributes: [logHead.lock()],
    loadAttributeMapInstances: [logChunks.load(CURRENT_CHUNK)],
  })
  addCheckIn(context: Context, { cardNumber }: { readonly cardNumber: string }): RPCResult<CheckIn> {
    const head = logHead.get(context);
    const timestampMs = Math.max(Date.now(), head?.lastTimestampMs ?? 0);
    const sequence = (head?.count ?? 0) + 1;
    const chunk: LogChunk = [...(logChunks.get(context, CURRENT_CHUNK) ?? []), [cardNumber, timestampMs]];
    if (chunk.length === PAGE_SIZE) {
      logChunks.set(context, chunkKey(Math.floor((sequence - 1) / PAGE_SIZE)), chunk);
      logChunks.delete(context, CURRENT_CHUNK);
    } else {
      logChunks.set(context, CURRENT_CHUNK, chunk);
    }
    logHead.set(context, { count: sequence, lastTimestampMs: timestampMs });
    return { output: { sequence, cardNumber, checkedInAt: new Date(timestampMs).toISOString() } };
  }

  @rpc({ isTransactional: true, outputCodec: voidCodec })
  leaveChain(_context: Context): RPCResult<void> {
    return { output: undefined, nextSteps: [StepMovement.of(this.closeGym, undefined)] };
  }
}

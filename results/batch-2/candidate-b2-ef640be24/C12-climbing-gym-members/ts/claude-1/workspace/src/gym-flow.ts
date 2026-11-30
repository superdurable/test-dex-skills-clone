import {
  Attribute,
  AttributeMap,
  Channel,
  StepList,
  StepMovement,
  Wait,
  declareRPCMethod,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

// ---------------------------------------------------------------- domain types

export interface Member {
  readonly cardNumber: string; // canonical form
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn: string | null; // YYYY-MM-DD
  readonly beltCertified: boolean;
}
export type MemberInput = Omit<Member, "cardNumber"> & { readonly cardNumber: string };
export interface MemberPatch {
  readonly cardNumber: string;
  readonly name?: string;
  readonly tier?: string;
  readonly waiverSignedOn?: string | null;
  readonly beltCertified?: boolean;
}
export type MemberResult =
  | { readonly status: "ok"; readonly member: Member }
  | { readonly status: "exists" | "notFound" }
  | { readonly status: "invalid"; readonly reason: string };

export interface CheckInRequest {
  readonly cardNumber: string;
  readonly at: string; // ISO time, supplied by the caller
}
export interface CheckInEntry {
  readonly sequence: number;
  readonly cardNumber: string;
  readonly at: string;
}
export interface CheckInPage {
  readonly status: "ok" | "notFound" | "invalid";
  readonly entries: readonly CheckInEntry[]; // newest first
  readonly olderPageToken?: string;
}
export type CheckInResult = { readonly status: "accepted" } | { readonly status: "invalid"; readonly reason: string };

export interface GymRun {
  readonly gymId: string;
  readonly name: string;
  readonly leaving: boolean;
}
interface LogState {
  readonly nextSequence: number;
  readonly newestArchivedToken?: string;
}
type Bucket = Record<string, Member>;

// ---------------------------------------------------------------- layout (persisted schema: do not change)

export const MEMBER_PARTITIONS = 4096; // ~75 members per partition at 300,000 members
export const PAGE_SIZE = 100;
export const CURRENT_PAGE = "current";
const MAX_BATCH = 200;

/** Whitespace removed, upper case. " abc-12345" and "ABC-12345" are one member. */
export function canonicalCardNumber(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

/** FNV-1a (32 bit) over the canonical card number's UTF-8 bytes. Version 1 of the layout. */
export function memberPartition(canonicalCard: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(canonicalCard, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `p1-${String(hash % MEMBER_PARTITIONS).padStart(4, "0")}`;
}

const pageToken = (firstSequence: number): string => String(firstSequence).padStart(12, "0");

/** Maps a caller token ("" = newest) to a chunk instance key, or undefined when malformed. */
export function resolvePageToken(token: string | undefined): string | undefined {
  if (token === undefined || token === "" || token === CURRENT_PAGE) return CURRENT_PAGE;
  if (!/^\d{12}$/.test(token) || Number(token) % PAGE_SIZE !== 0) return undefined;
  return token;
}

// ---------------------------------------------------------------- persistence

const members = new AttributeMap<Bucket>("members", jsonCodec<Bucket>({ typeName: "MemberBucket" }));
const logState = new Attribute<LogState>("check-in-log-state", jsonCodec<LogState>({ typeName: "LogState" }));
const logChunks = new AttributeMap<CheckInEntry[]>("check-in-log", jsonCodec<CheckInEntry[]>({ typeName: "CheckInChunk" }));
const checkIns = new Channel<CheckInRequest>("check-ins", jsonCodec<CheckInRequest>({ typeName: "CheckInRequest" }));
const leaveRequests = new Channel<string>("leave-requests", stringCodec);

export const memberBucket = (cardNumber: string) => memberPartition(canonicalCardNumber(cardNumber));
export { members, logState, logChunks };

// ---------------------------------------------------------------- steps

// dex:group group-id:log group-label:"Check-in log"
// dex:explanation text:"Appends queued check-ins to the gym's log in order and closes the gym when it leaves the chain."
class ConsumeCheckIns implements Step<GymRun> {
  public readonly inputCodec = jsonCodec<GymRun>({ typeName: "GymRun" });

  public getStepType(): string {
    return "ConsumeCheckIns";
  }

  public getStepOptions() {
    return { executeLoadAttributeMapInstances: [logChunks.load(CURRENT_PAGE)] };
  }

  public waitFor(_context: Context, run: GymRun): Wait {
    // Check-ins are declared first so they are recorded before a leave request wins.
    // While leaving, take whatever is queued right now, without waiting.
    if (run.leaving) return Wait.until(checkIns.range(undefined, MAX_BATCH));
    return Wait.anyOf(checkIns.range(1, MAX_BATCH), leaveRequests.forOne());
  }

  public execute(context: Context, run: GymRun): StepDecision {
    const batch = checkIns.results(context);
    const leaving = run.leaving || leaveRequests.results(context).length > 0;
    if (batch.length > 0) {
      let state: LogState = logState.get(context) ?? { nextSequence: 0 };
      let chunk: CheckInEntry[] = [...(logChunks.get(context, CURRENT_PAGE) ?? [])];
      for (const request of batch) {
        if (chunk.length === PAGE_SIZE) {
          const token = pageToken(state.nextSequence - PAGE_SIZE);
          logChunks.set(context, token, chunk); // archived chunk: immutable from now on
          state = { ...state, newestArchivedToken: token };
          chunk = [];
        }
        chunk.push({ sequence: state.nextSequence, cardNumber: request.cardNumber, at: request.at });
        state = { ...state, nextSequence: state.nextSequence + 1 };
      }
      logChunks.set(context, CURRENT_PAGE, chunk);
      logState.set(context, state);
    }
    if (!leaving) return goTo(ConsumeCheckIns, run);
    // Closes the whole gym (directory and log) only when no check-in is still queued.
    return forceCompleteIfChannelsEmpty("left", StepMovement.of(ConsumeCheckIns, { ...run, leaving: true }), checkIns);
  }
}

// ---------------------------------------------------------------- flow

/** One gym: its member directory and check-in log. Open from joining the chain until leaving it. */
export class GymFlow implements Flow<GymRun> {
  private readonly consumeCheckIns = new ConsumeCheckIns();

  public getFlowType(): string {
    return "GymFlow";
  }
  public getSteps(): StepList<GymRun> {
    return StepList.startStep(this.consumeCheckIns);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [logState, members, logChunks], channels: [checkIns, leaveRequests] };
  }

  /** Invoke with the bucket of the card locked and loaded. */
  public registerMember(context: Context, input: MemberInput): RPCResult<MemberResult> {
    const invalid = validateMember(input);
    if (invalid) return { output: { status: "invalid", reason: invalid } };
    const card = canonicalCardNumber(input.cardNumber);
    const key = memberPartition(card);
    const bucket = members.get(context, key) ?? {};
    if (bucket[card]) return { output: { status: "exists" } };
    const member: Member = {
      cardNumber: card,
      name: input.name.trim(),
      tier: input.tier.trim(),
      waiverSignedOn: input.waiverSignedOn,
      beltCertified: input.beltCertified,
    };
    members.set(context, key, { ...bucket, [card]: member });
    return { output: { status: "ok", member } };
  }

  /** Invoke with the bucket of the card locked and loaded. Only the fields present change. */
  public updateMember(context: Context, patch: MemberPatch): RPCResult<MemberResult> {
    const card = canonicalCardNumber(patch.cardNumber);
    const key = memberPartition(card);
    const bucket = members.get(context, key) ?? {};
    const current = bucket[card];
    if (!current) return { output: { status: "notFound" } };
    const next: Member = {
      ...current,
      ...(patch.name !== undefined && { name: patch.name.trim() }),
      ...(patch.tier !== undefined && { tier: patch.tier.trim() }),
      ...(patch.waiverSignedOn !== undefined && { waiverSignedOn: patch.waiverSignedOn }),
      ...(patch.beltCertified !== undefined && { beltCertified: patch.beltCertified }),
    };
    const invalid = validateMember(next);
    if (invalid) return { output: { status: "invalid", reason: invalid } };
    members.set(context, key, { ...bucket, [card]: next });
    return { output: { status: "ok", member: next } };
  }

  /** Only validates and queues; the single consumer Step writes the log. */
  public recordCheckIn(context: Context, request: CheckInRequest): RPCResult<CheckInResult> {
    const card = canonicalCardNumber(request.cardNumber);
    if (card === "") return { output: { status: "invalid", reason: "card number is required" } };
    if (Number.isNaN(Date.parse(request.at))) return { output: { status: "invalid", reason: "check-in time is invalid" } };
    checkIns.publish(context, { cardNumber: card, at: request.at });
    return { output: { status: "accepted" } };
  }

  /** Invoke with the page's chunk loaded. Page tokens are chunks: archived pages never change. */
  public getCheckInPage(context: Context, input: { readonly pageToken: string }): RPCResult<CheckInPage> {
    const key = resolvePageToken(input.pageToken);
    if (key === undefined) return { output: { status: "invalid", entries: [] } };
    const state = logState.get(context);
    if (key !== CURRENT_PAGE) {
      if (!state?.newestArchivedToken || key > state.newestArchivedToken) return { output: { status: "notFound", entries: [] } };
    }
    const chunk = logChunks.get(context, key) ?? [];
    const olderPageToken =
      key === CURRENT_PAGE
        ? state?.newestArchivedToken
        : Number(key) >= PAGE_SIZE
          ? pageToken(Number(key) - PAGE_SIZE)
          : undefined;
    return { output: { status: "ok", entries: [...chunk].reverse(), olderPageToken } };
  }

  /** The gym leaves the chain: queued check-ins are logged, then the whole gym closes. */
  public leaveChain(context: Context, reason: string): void {
    leaveRequests.publish(context, reason);
  }
}

function validateMember(m: { cardNumber: string; name: string; tier: string; waiverSignedOn: string | null; beltCertified: boolean }): string | undefined {
  if (canonicalCardNumber(m.cardNumber) === "") return "card number is required";
  if (m.name.trim() === "") return "name is required";
  if (m.tier.trim() === "") return "tier is required";
  if (m.waiverSignedOn !== null && !/^\d{4}-\d{2}-\d{2}$/.test(m.waiverSignedOn)) return "waiver date must be YYYY-MM-DD";
  if (typeof m.beltCertified !== "boolean") return "belay certification must be true or false";
  return undefined;
}

declareRPCMethod(GymFlow, "registerMember", {});
declareRPCMethod(GymFlow, "updateMember", {});
declareRPCMethod(GymFlow, "recordCheckIn", {});
declareRPCMethod(GymFlow, "getCheckInPage", {});
declareRPCMethod(GymFlow, "leaveChain", { inputCodec: stringCodec });

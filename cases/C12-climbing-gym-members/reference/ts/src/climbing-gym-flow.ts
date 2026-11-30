/** ClimbingGymFlow: one long-lived run per gym holds its member directory and check-in log. */

import {
  Attribute,
  AttributeMap,
  StepList,
  jsonCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
} from "@superdurable/dex";

// Persisted layout: changing the count or the hash moves members to other partitions.
export const MEMBER_PARTITION_COUNT = 1000;
const FNV_OFFSET_BASIS_32 = 2166136261;
const FNV_PRIME_32 = 16777619;

export const CURRENT_CHECK_IN_CHUNK = "current";
// One chunk is one page of the log.
export const CHECK_IN_CHUNK_SIZE = 100;

export interface GymMember {
  readonly cardNumber: string;
  readonly fullName: string;
  readonly membershipTier: string;
  /** ISO date, such as "2026-03-14". */
  readonly waiverSignedDate: string;
  readonly belayCertified: boolean;
}

/** The fields a front desk changes; absent fields keep their stored value. */
export interface GymMemberChange {
  readonly cardNumber: string;
  readonly fullName?: string;
  readonly membershipTier?: string;
  readonly waiverSignedDate?: string;
  readonly belayCertified?: boolean;
}

export interface MemberPartition {
  readonly membersByCardNumber: Readonly<Record<string, GymMember>>;
}

export interface CheckIn {
  readonly sequence: number;
  readonly cardNumber: string;
  /** Check-in time from the front desk, in epoch milliseconds. */
  readonly checkedInAtMillis: number;
}

export interface CheckInInput {
  readonly cardNumber: string;
  readonly checkedInAtMillis: number;
}

export interface CheckInChunk {
  readonly checkIns: readonly CheckIn[];
}

export interface CheckInLogState {
  readonly nextSequence: number;
  readonly newestArchivedChunkToken: string;
}

export interface CheckInPageRequest {
  readonly pageToken: string;
}

export interface CheckInPage {
  readonly pageToken: string;
  /** Newest first. */
  readonly checkIns: readonly CheckIn[];
  /** The next older page, or "" at the oldest page. */
  readonly olderPageToken: string;
}

const gymMemberCodec = jsonCodec<GymMember>({ typeName: "GymMember" });
const gymMemberChangeCodec = jsonCodec<GymMemberChange>({ typeName: "GymMemberChange" });
const cardNumberCodec = jsonCodec<string>({ typeName: "CardNumber" });
const checkInCodec = jsonCodec<CheckIn>({ typeName: "CheckIn" });
const checkInInputCodec = jsonCodec<CheckInInput>({ typeName: "CheckInInput" });
const checkInPageRequestCodec = jsonCodec<CheckInPageRequest>({ typeName: "CheckInPageRequest" });
const checkInPageCodec = jsonCodec<CheckInPage>({ typeName: "CheckInPage" });

const membersByCardPartition = new AttributeMap(
  "members_by_card_partition",
  jsonCodec<MemberPartition>({ typeName: "MemberPartition" }),
);
const checkInLogState = new Attribute(
  "check_in_log_state",
  jsonCodec<CheckInLogState>({ typeName: "CheckInLogState" }),
);
const checkInChunks = new AttributeMap(
  "check_in_chunks",
  jsonCodec<CheckInChunk>({ typeName: "CheckInChunk" }),
);

export class ClimbingGymFlow implements Flow<void> {
  public readonly membersByCardPartition = membersByCardPartition;
  public readonly checkInLogState = checkInLogState;
  public readonly checkInChunks = checkInChunks;

  public getFlowType(): string {
    return "ClimbingGymFlow";
  }

  public getSteps() {
    return StepList.empty();
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [this.membersByCardPartition, this.checkInLogState, this.checkInChunks] };
  }

  /** Registers a member or replaces the whole record; the caller locks and loads the card's partition. */
  @rpc({ name: "UpsertMember", inputCodec: gymMemberCodec, outputCodec: gymMemberCodec })
  public upsertMember(context: Context, input: GymMember): RPCResult<GymMember> {
    const { canonicalCardNumber, partitionName } = cardPartition(input.cardNumber);
    const member: GymMember = { ...input, cardNumber: canonicalCardNumber };
    const partition = this.membersByCardPartition.get(context, partitionName);
    this.membersByCardPartition.set(context, partitionName, {
      membersByCardNumber: { ...(partition?.membersByCardNumber ?? {}), [canonicalCardNumber]: member },
    });
    return { output: member };
  }

  /** Applies only the changed fields; the caller locks and loads the card's partition. */
  @rpc({ name: "UpdateMember", inputCodec: gymMemberChangeCodec, outputCodec: gymMemberCodec })
  public updateMember(context: Context, input: GymMemberChange): RPCResult<GymMember> {
    const { canonicalCardNumber, partitionName } = cardPartition(input.cardNumber);
    const partition = this.membersByCardPartition.get(context, partitionName);
    const current = partition?.membersByCardNumber[canonicalCardNumber];
    if (current === undefined) {
      throw new Error(`member "${canonicalCardNumber}" not found`);
    }
    const updated: GymMember = {
      cardNumber: canonicalCardNumber,
      fullName: input.fullName ?? current.fullName,
      membershipTier: input.membershipTier ?? current.membershipTier,
      waiverSignedDate: input.waiverSignedDate ?? current.waiverSignedDate,
      belayCertified: input.belayCertified ?? current.belayCertified,
    };
    this.membersByCardPartition.set(context, partitionName, {
      membersByCardNumber: { ...partition!.membersByCardNumber, [canonicalCardNumber]: updated },
    });
    return { output: updated };
  }

  /** Reads one member; the caller loads only the card's partition. */
  @rpc({ name: "GetMemberByCard", inputCodec: cardNumberCodec, outputCodec: gymMemberCodec })
  public getMemberByCard(context: Context, input: string): RPCResult<GymMember> {
    const { canonicalCardNumber, partitionName } = cardPartition(input);
    const member = this.membersByCardPartition.get(context, partitionName)?.membersByCardNumber[canonicalCardNumber];
    if (member === undefined) {
      throw new Error(`member "${canonicalCardNumber}" not found`);
    }
    return { output: member };
  }

  /** Appends one check-in and archives the current chunk when it is full, in one commit. */
  @rpc({
    name: "RecordCheckIn",
    inputCodec: checkInInputCodec,
    outputCodec: checkInCodec,
    lockAttributes: [checkInLogState.lock(), checkInChunks.lock(CURRENT_CHECK_IN_CHUNK)],
    loadAttributeMapInstances: [checkInChunks.load(CURRENT_CHECK_IN_CHUNK)],
  })
  public recordCheckIn(context: Context, input: CheckInInput): RPCResult<CheckIn> {
    const state = this.checkInLogState.get(context);
    const currentChunk = this.checkInChunks.get(context, CURRENT_CHECK_IN_CHUNK);
    const checkIn: CheckIn = {
      sequence: state.nextSequence,
      cardNumber: canonicalCardNumber(input.cardNumber),
      checkedInAtMillis: input.checkedInAtMillis,
    };
    let newestArchivedChunkToken = state.newestArchivedChunkToken;
    let nextChunk: CheckInChunk;
    if (currentChunk.checkIns.length === CHECK_IN_CHUNK_SIZE) {
      newestArchivedChunkToken = archivedChunkToken(currentChunk.checkIns[0]!.sequence);
      this.checkInChunks.set(context, newestArchivedChunkToken, currentChunk);
      nextChunk = { checkIns: [checkIn] };
    } else {
      nextChunk = { checkIns: [...currentChunk.checkIns, checkIn] };
    }
    this.checkInChunks.set(context, CURRENT_CHECK_IN_CHUNK, nextChunk);
    this.checkInLogState.set(context, { nextSequence: state.nextSequence + 1, newestArchivedChunkToken });
    return { output: checkIn };
  }

  /** Returns one page, newest first; the caller loads only the chunk the token names. */
  @rpc({ name: "GetCheckInPage", inputCodec: checkInPageRequestCodec, outputCodec: checkInPageCodec })
  public getCheckInPage(context: Context, input: CheckInPageRequest): RPCResult<CheckInPage> {
    const pageToken = validateCheckInPageToken(input.pageToken);
    const chunk = this.checkInChunks.get(context, pageToken);
    if (chunk === undefined) {
      throw new Error(`check-in page "${pageToken}" not found`);
    }
    let olderPageToken = "";
    if (chunk.checkIns.length > 0) {
      if (pageToken === CURRENT_CHECK_IN_CHUNK) {
        olderPageToken = this.checkInLogState.get(context).newestArchivedChunkToken;
      } else {
        const firstSequence = Number(pageToken);
        if (firstSequence > 1) {
          olderPageToken = archivedChunkToken(firstSequence - CHECK_IN_CHUNK_SIZE);
        }
      }
    }
    return { output: { pageToken, checkIns: [...chunk.checkIns].reverse(), olderPageToken } };
  }
}

export interface CardPartition {
  readonly canonicalCardNumber: string;
  readonly partitionName: string;
}

/** The partition of one card number; the controller and every RPC use this same function. */
export function cardPartition(cardNumber: string): CardPartition {
  const canonical = canonicalCardNumber(cardNumber);
  const hash = fnv1a32(Buffer.from(canonical, "ascii"));
  return {
    canonicalCardNumber: canonical,
    partitionName: `partition-${String(hash % MEMBER_PARTITION_COUNT).padStart(3, "0")}`,
  };
}

/** Removes ASCII whitespace and upper-cases ASCII letters: " abc-12345" -> "ABC-12345". */
export function canonicalCardNumber(cardNumber: string): string {
  let canonical = "";
  for (const character of cardNumber) {
    const code = character.charCodeAt(0);
    if (code > 0x7f) {
      throw new Error("cardNumber must contain only ASCII characters");
    }
    if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
      continue;
    }
    canonical += code >= 0x61 && code <= 0x7a ? String.fromCharCode(code - 0x20) : character;
  }
  if (canonical.length === 0) {
    throw new Error("cardNumber is required");
  }
  return canonical;
}

export function fnv1a32(value: Uint8Array): number {
  let hash = FNV_OFFSET_BASIS_32;
  for (const octet of value) {
    hash = Math.imul(hash ^ octet, FNV_PRIME_32) >>> 0;
  }
  return hash;
}

/** "" or "current" is the newest page; an archived token is the zero-padded first sequence. */
export function validateCheckInPageToken(pageToken: string): string {
  if (pageToken.length === 0 || pageToken === CURRENT_CHECK_IN_CHUNK) {
    return CURRENT_CHECK_IN_CHUNK;
  }
  if (!/^\d{20}$/.test(pageToken)) {
    throw new Error(`invalid page token "${pageToken}"`);
  }
  const firstSequence = Number(pageToken);
  if (firstSequence === 0 || (firstSequence - 1) % CHECK_IN_CHUNK_SIZE !== 0) {
    throw new Error(`invalid page token "${pageToken}"`);
  }
  return pageToken;
}

export function archivedChunkToken(firstSequence: number): string {
  return String(firstSequence).padStart(20, "0");
}

export const climbingGymFlow = new ClimbingGymFlow();

import { setTimeout as sleep } from "node:timers/promises";
import {
  Client, RpcLockConflictError, StopType,
  type StartFlowOptions,
} from "@superdurable/dex";
import {
  GymFlow, logChunks, logState, members,
  type CheckInOutcome, type MemberOutcome,
} from "./gym-flow.js";
import {
  CHECK_IN_PAGE_SIZE, CURRENT_CHUNK, archiveToken, canonicalCardNumber, memberBucket,
  type CheckIn, type Member, type MemberChanges,
} from "./model.js";

export interface CheckInPage {
  readonly outcome: "ok" | "not-found";
  readonly pageToken?: string;
  readonly entries: readonly CheckIn[]; // newest first
  readonly nextPageToken: string; // "" when there is no older page
}

const LOCK_RETRIES = 5;

/** Thin boundary: one method per user action or read. Every call addresses one gym. */
export class GymController {
  public constructor(private readonly client: Client, private readonly gymFlow: GymFlow) {}

  private flowId(gymId: string): string {
    return `gym-${gymId.trim()}`;
  }

  /** A gym joins the chain: its directory and log are opened. Idempotent per gym. */
  public async joinGym(gymId: string, gymName: string): Promise<void> {
    const options: StartFlowOptions = { requestId: `join-${gymId.trim()}`, ignoreAlreadyStarted: true };
    await this.client.startFlow(this.gymFlow, this.flowId(gymId), { gymId: gymId.trim(), gymName }, options);
  }

  /** A gym leaves the chain: directory and log close as a whole. */
  public async leaveGym(gymId: string): Promise<void> {
    await this.client.stopFlow(this.flowId(gymId), { type: StopType.FORCE_COMPLETE, reason: "gym left the chain", output: "left" });
  }

  public async registerMember(gymId: string, input: Omit<Member, "cardNumber"> & { cardNumber: string }): Promise<MemberOutcome> {
    let card: string;
    try {
      card = canonicalCardNumber(input.cardNumber);
    } catch (failure) {
      return { outcome: "invalid", reason: (failure as Error).message };
    }
    const bucket = memberBucket(card);
    return this.withLockRetry(() =>
      this.client.invokeRPCWithOptions(this.gymFlow.registerMember, this.flowId(gymId),
        { bucket, member: { ...input, cardNumber: card } }, this.bucketOptions(bucket)));
  }

  public async updateMember(gymId: string, cardNumber: string, changes: MemberChanges): Promise<MemberOutcome> {
    let card: string;
    try {
      card = canonicalCardNumber(cardNumber);
    } catch (failure) {
      return { outcome: "invalid", reason: (failure as Error).message };
    }
    const bucket = memberBucket(card);
    return this.withLockRetry(() =>
      this.client.invokeRPCWithOptions(this.gymFlow.updateMember, this.flowId(gymId),
        { bucket, cardNumber: card, changes }, this.bucketOptions(bucket)));
  }

  /** Reads only the one partition that holds the card; never the whole directory. */
  public async getMember(gymId: string, cardNumber: string): Promise<Member | undefined> {
    const card = canonicalCardNumber(cardNumber);
    const [bucket] = await this.client.getAttributes(this.flowId(gymId), members.instance(memberBucket(card)));
    return bucket?.[card];
  }

  public async recordCheckIn(gymId: string, cardNumber: string, checkedInAt: string): Promise<CheckInOutcome> {
    return this.client.invokeRPC(this.gymFlow.recordCheckIn, this.flowId(gymId), { cardNumber, checkedInAt });
  }

  /** Newest page when pageToken is empty; otherwise the token from a previous page's nextPageToken. */
  public async getCheckInPage(gymId: string, pageToken = ""): Promise<CheckInPage> {
    const token = pageToken === "" ? CURRENT_CHUNK : pageToken;
    if (token !== CURRENT_CHUNK && !/^\d{12}$/.test(token)) return { outcome: "not-found", entries: [], nextPageToken: "" };
    const [state, chunk] = await this.client.getAttributes(this.flowId(gymId), logState, logChunks.instance(token));
    const archived = state?.archivedChunks ?? 0;
    if (chunk === undefined) {
      // An empty log has no current chunk yet; any other missing token does not exist.
      return token === CURRENT_CHUNK
        ? { outcome: "ok", pageToken: token, entries: [], nextPageToken: "" }
        : { outcome: "not-found", entries: [], nextPageToken: "" };
    }
    const index = token === CURRENT_CHUNK ? archived : Number(token);
    return {
      outcome: "ok",
      pageToken: token,
      entries: [...chunk.entries].reverse().slice(0, CHECK_IN_PAGE_SIZE),
      nextPageToken: index > 0 ? archiveToken(index - 1) : "",
    };
  }

  private bucketOptions(bucket: string) {
    return { lockAttributeMapInstances: [members.lock(bucket)], loadAttributeMapInstances: [members.load(bucket)] };
  }

  /** Another desk holds the partition lock: retry briefly, then tell the caller to try again. */
  private async withLockRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (failure) {
        if (!(failure instanceof RpcLockConflictError) || attempt >= LOCK_RETRIES) throw failure;
        await sleep(20 * (attempt + 1)); // operational backoff only
      }
    }
  }
}

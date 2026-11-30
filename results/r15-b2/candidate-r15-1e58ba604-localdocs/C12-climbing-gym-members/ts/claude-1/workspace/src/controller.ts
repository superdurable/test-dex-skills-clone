import {
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, RpcLockConflictError, AttributeMatch,
} from "@superdurable/dex";
import { randomUUID } from "node:crypto";
import { startGymApplication, type GymApplication } from "./app.js";
import {
  CHUNK_SIZE, PAGE_SIZE, activeSegment, chunkKey, gymFlowId, gymStatus, logChunks, logCount, members, normalizeCard, normalizeGymId,
  segmentFlowId, shardFlowId, shardOf, validDate, type LogEntry, type Member, type MemberPatch,
} from "./model.js";

export class GymNotOpenError extends Error {}
export class MemberAlreadyExistsError extends Error {}
export class MemberNotFoundError extends Error {}
/** Another desk is changing the same member (or the log is full of pending entries): try again. */
export class TryAgainError extends Error {}

export interface MemberInput {
  readonly cardNumber: string;
  readonly name: string;
  readonly tier: string;
  readonly waiverSignedOn?: string | null;
  readonly beltCertified?: boolean;
}
export interface LogPage {
  readonly entries: readonly { readonly cardNumber: string; readonly at: string }[];
  /** Token that re-reads exactly this page. */
  readonly pageToken: string;
  /** Token for the next older page; undefined at the beginning of the log. */
  readonly olderPageToken?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal controller: starts the application and exposes every user action and state read.
 * Gym ids and card numbers are normalized here (card: case and whitespace are ignored).
 */
export class GymController {
  private constructor(private readonly app: GymApplication) {}

  public static async start(serverAddress: string): Promise<GymController> {
    return new GymController(await startGymApplication(serverAddress));
  }
  public stop(): Promise<void> { return this.app.stop(); }

  // ---- gym lifecycle ----
  /** Opens a gym's directory and log. Resolves when it is ready. Opening an open gym is a no-op. */
  public async openGym(rawGymId: string): Promise<void> {
    const gymId = normalizeGymId(rawGymId);
    const { client, gymFlow } = this.app;
    try {
      await client.startFlow(gymFlow, gymFlowId(gymId), { gymId }, { idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    await client.waitForAttributeMatch(gymFlowId(gymId), gymStatus, AttributeMatch.equalTo("open"), { requestTimeoutMs: 60_000 });
  }
  /** Closes the gym as a whole: its members and log stop existing for callers. */
  public async closeGym(rawGymId: string): Promise<void> {
    const gymId = normalizeGymId(rawGymId);
    const { client, gymFlow } = this.app;
    await this.requireOpen(gymId);
    try {
      await client.invokeRPC(gymFlow.closeGym, gymFlowId(gymId));
    } catch (error: unknown) {
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
    }
    await client.waitForFlow(gymFlowId(gymId), 60_000);
  }
  public async gymState(rawGymId: string): Promise<"open" | "closed"> {
    const gymId = normalizeGymId(rawGymId);
    try {
      const [status] = await this.app.client.getAttributes(gymFlowId(gymId), gymStatus);
      return status === "open" ? "open" : "closed";
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return "closed";
      throw error;
    }
  }
  private async requireOpen(gymId: string): Promise<void> {
    if ((await this.gymState(gymId)) !== "open") throw new GymNotOpenError(`gym ${gymId} is not open`);
  }

  // ---- members ----
  public async registerMember(rawGymId: string, input: MemberInput): Promise<Member> {
    const gymId = normalizeGymId(rawGymId);
    const member: Member = {
      cardNumber: normalizeCard(input.cardNumber),
      name: input.name,
      tier: input.tier,
      waiverSignedOn: validDate(input.waiverSignedOn),
      beltCertified: input.beltCertified ?? false,
    };
    const { client, shardFlow } = this.app;
    await this.requireOpen(gymId);
    const result = await this.withMemberLock(gymId, member.cardNumber, (flowId, options) =>
      client.invokeRPCWithOptions(shardFlow.registerMember, flowId, member, options));
    if (result.status === "exists") throw new MemberAlreadyExistsError(member.cardNumber);
    return result.member!;
  }

  /** Partial update; only the fields present change. */
  public async updateMember(rawGymId: string, rawCard: string, patch: MemberPatch): Promise<Member> {
    const gymId = normalizeGymId(rawGymId);
    const cardNumber = normalizeCard(rawCard);
    const clean: MemberPatch = { ...patch, ...(patch.waiverSignedOn !== undefined ? { waiverSignedOn: validDate(patch.waiverSignedOn) } : {}) };
    const { client, shardFlow } = this.app;
    await this.requireOpen(gymId);
    const result = await this.withMemberLock(gymId, cardNumber, (flowId, options) =>
      client.invokeRPCWithOptions(shardFlow.updateMember, flowId, { cardNumber, patch: clean }, options));
    if (result.status === "not-found") throw new MemberNotFoundError(cardNumber);
    return result.member!;
  }

  /** Reads one member without a Worker; loads nothing else of the directory. */
  public async getMember(rawGymId: string, rawCard: string): Promise<Member | undefined> {
    const gymId = normalizeGymId(rawGymId);
    const cardNumber = normalizeCard(rawCard);
    await this.requireOpen(gymId);
    const [member] = await this.app.client.getAttributes(shardFlowId(gymId, shardOf(cardNumber)), members.instance(cardNumber));
    return member;
  }

  private async withMemberLock<T>(
    gymId: string, card: string,
    call: (flowId: string, options: { lockAttributeMapInstances: ReturnType<typeof members.lock>[]; loadAttributeMapInstances: ReturnType<typeof members.load>[]; requestId: string }) => Promise<T>,
  ): Promise<T> {
    const flowId = shardFlowId(gymId, shardOf(card));
    const options = { lockAttributeMapInstances: [members.lock(card)], loadAttributeMapInstances: [members.load(card)], requestId: randomUUID() };
    // A lock conflict ran no handler, so the same request id may be retried; after a few tries tell the caller.
    for (let attempt = 0; ; attempt++) {
      try {
        return await call(flowId, options);
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          if (attempt >= 4) throw new TryAgainError(`member ${card} is being changed by another desk`);
          await sleep(25 * 2 ** attempt + Math.random() * 25);
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) throw new GymNotOpenError(`gym ${gymId} is not open`);
        throw error;
      }
    }
  }

  // ---- check-ins ----
  /** Appends a check-in to the gym's log. `at` is epoch ms (defaults to now). */
  public async checkIn(rawGymId: string, rawCard: string, at: number = Date.now()): Promise<void> {
    const gymId = normalizeGymId(rawGymId);
    const entry: LogEntry = [normalizeCard(rawCard), at];
    const { client, logFlow } = this.app;
    for (let attempt = 0; attempt < 20; attempt++) {
      const segment = await this.activeSegment(gymId);
      try {
        const { accepted } = await client.invokeRPC(logFlow.checkIn, segmentFlowId(gymId, segment), entry);
        if (accepted) return;
      } catch (error: unknown) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
          await this.requireOpen(gymId);
        } else {
          throw error;
        }
      }
      await sleep(50); // segment sealed or not yet visible: the gym is opening the next one
    }
    throw new TryAgainError("check-in log is switching segments");
  }

  private async activeSegment(gymId: string): Promise<number> {
    let status: string | undefined;
    let segment: number | undefined;
    try {
      [status, segment] = await this.app.client.getAttributes(gymFlowId(gymId), gymStatus, activeSegment);
    } catch (error: unknown) {
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    if (status !== "open") throw new GymNotOpenError(`gym ${gymId} is not open`);
    return segment ?? 0;
  }

  /**
   * One page of 100 check-ins, newest first. Without a token: the newest entries now. Every page
   * returns `pageToken` (re-reads the same entries forever) and `olderPageToken` (the next page).
   */
  public async getCheckInPage(rawGymId: string, pageToken?: string): Promise<LogPage> {
    const gymId = normalizeGymId(rawGymId);
    const client = this.app.client;
    let segment: number;
    let index: number | undefined; // exclusive upper local index of the segment being read
    let frozen: number[] = []; // counts of older segments, fixed when the page was first read
    if (pageToken === undefined) {
      segment = await this.activeSegment(gymId);
    } else {
      const m = /^(\d+):(\d+)((?:,\d+)*)$/.exec(pageToken);
      if (!m) throw new TypeError("bad page token");
      segment = Number(m[1]);
      index = Number(m[2]);
      frozen = m[3] ? m[3].slice(1).split(",").map(Number) : [];
    }
    await this.requireOpen(gymId);
    // A segment keeps absorbing a few in-flight entries after it is sealed, so the count of an
    // older segment is read once and then pinned in the page token: re-reading shows the same page.
    const readCount = async (seg: number) => (await client.getAttributes(segmentFlowId(gymId, seg), logCount))[0] ?? 0;
    if (index === undefined) index = await readCount(segment);
    const startIndex = index;
    const crossed: number[] = [];
    const out: { cardNumber: string; at: string }[] = [];
    const enter = async (seg: number): Promise<number> => {
      const pinned = frozen.shift();
      const count = pinned ?? (await readCount(seg));
      crossed.push(count);
      return count;
    };
    const startSegment = segment;
    while (out.length < PAGE_SIZE && segment >= 0) {
      if (index === undefined) index = await enter(segment);
      const lo = Math.max(0, index - (PAGE_SIZE - out.length));
      if (index > lo) {
        const first = Math.floor(lo / CHUNK_SIZE);
        const last = Math.floor((index - 1) / CHUNK_SIZE);
        const flowId = segmentFlowId(gymId, segment);
        const ns = first === last ? [first] : [first, last];
        const keys = ns.map((n) => logChunks.instance(chunkKey(n)));
        const read = await client.getAttributes(flowId, ...(keys as [typeof keys[0], ...typeof keys]), logChunks.instance("current"));
        const current = read[read.length - 1] as LogEntry[] | undefined;
        for (let j = index - 1; j >= lo; j--) {
          const slot = ns.indexOf(Math.floor(j / CHUNK_SIZE));
          const chunk = (read[slot] as LogEntry[] | undefined) ?? current ?? [];
          const entry = chunk[j % CHUNK_SIZE];
          if (entry === undefined) throw new Error(`log hole at ${segment}:${j}`);
          out.push({ cardNumber: entry[0], at: new Date(entry[1]).toISOString() });
        }
      }
      index = lo;
      if (index === 0) {
        segment -= 1;
        index = undefined;
      }
    }
    if (segment >= 0 && index === undefined) index = await readCount(segment);
    const startToken = `${startSegment}:${startIndex}${crossed.map((c) => `,${c}`).join("")}`;
    const older = segment < 0 ? undefined : `${segment}:${index}`;
    return { entries: out, pageToken: startToken, ...(older ? { olderPageToken: older } : {}) };
  }

  /** Number of check-ins in one segment (for state inspection). */
  public async segmentCount(rawGymId: string, segment: number): Promise<number> {
    return (await this.app.client.getAttributes(segmentFlowId(normalizeGymId(rawGymId), segment), logCount))[0] ?? 0;
  }
}

import { randomUUID } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
  IdReusePolicy, Registry, RpcLockConflictError, StopType, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  CHUNKS_PER_SEGMENT, CheckInLogFlow, GymFlow, archived, canonicalCard, chunkKey, chunks, logSegment,
  members, partitionOf,
  type CheckIn, type Member, type MemberPatch, type RegisterResult, type UpdateResult,
} from "./gym.js";

export interface LogPage {
  readonly entries: readonly CheckIn[]; // newest first
  readonly olderPageToken?: string; // absent on the oldest page
}

const gymFlowId = (gym: string): string => `gym.${gym}`;
const segmentFlowId = (gym: string, segment: number): string => `gym.${gym}.log.${segment}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function checkGymId(gym: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(gym)) throw new RangeError(`invalid gym id: ${gym}`);
}

/** Thrown when lock contention persists; the caller may try again. */
export class TryAgainError extends Error {}
/** Thrown when the gym has left the chain. */
export class GymClosedError extends Error {}

export class GymController {
  private constructor(
    private readonly gymFlow: GymFlow,
    private readonly logFlow: CheckInLogFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly cache: ReturnType<typeof openBlobCache>,
  ) {}

  static async start(serverAddress: string, blobCacheDirectory: string): Promise<GymController> {
    const gymFlow = new GymFlow();
    const logFlow = new CheckInLogFlow();
    const registry = new Registry([gymFlow, logFlow]);
    const cache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      cache.close();
      throw failure;
    }
    return new GymController(gymFlow, logFlow, new Client(registry, cache, { serverAddress }), worker, cache);
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.cache.close();
  }

  // ----- gym lifecycle -----
  /** Opens the gym's directory and first log segment. Returns false when already open. */
  async joinGym(gym: string): Promise<boolean> {
    checkGymId(gym);
    let fresh = true;
    try {
      await this.client.startFlow(this.gymFlow, gymFlowId(gym), undefined, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        requestId: `join-${randomUUID()}`,
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
      fresh = false;
    }
    await this.ensureSegment(gym, 0);
    return fresh;
  }

  /** Closes the directory and the whole log. Check-ins and updates fail afterwards. */
  async leaveGym(gym: string): Promise<void> {
    checkGymId(gym);
    // Close the directory first: advanceLogSegment then fails, so no new segment can open.
    await this.stopQuietly(gymFlowId(gym));
    const [seg] = await this.client.getAttributes(gymFlowId(gym), logSegment).catch(() => [undefined] as const);
    const last = seg ?? 0;
    for (let s = 0; s <= last; s++) await this.stopQuietly(segmentFlowId(gym, s));
  }

  private async stopQuietly(flowId: string): Promise<void> {
    try {
      await this.client.stopFlow(flowId, { type: StopType.TERMINATE, reason: "gym left the chain" });
    } catch (e) {
      if (!(e instanceof FlowNotActiveOrNotFoundError) && !(e instanceof FlowNotFoundError)) throw e;
    }
  }

  private async ensureSegment(gym: string, segment: number): Promise<void> {
    try {
      await this.client.startFlow(this.logFlow, segmentFlowId(gym, segment), undefined, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        requestId: `seg-${randomUUID()}`,
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
  }

  // ----- members -----
  async registerMember(gym: string, member: Member): Promise<RegisterResult> {
    checkGymId(gym);
    const partition = partitionOf(canonicalCard(member.card));
    return this.withRetry(() =>
      this.client.invokeRPCWithOptions(this.gymFlow.registerMember, gymFlowId(gym), member, {
        lockAttributeMapInstances: [members.lock(partition)],
        loadAttributeMapInstances: [members.load(partition)],
      }),
    );
  }

  async updateMember(gym: string, card: string, patch: MemberPatch): Promise<UpdateResult> {
    checkGymId(gym);
    const partition = partitionOf(canonicalCard(card));
    return this.withRetry(() =>
      this.client.invokeRPCWithOptions(this.gymFlow.updateMember, gymFlowId(gym), { card, patch }, {
        lockAttributeMapInstances: [members.lock(partition)],
        loadAttributeMapInstances: [members.load(partition)],
      }),
    );
  }

  /** Reads one partition of the directory; never loads the rest. */
  async getMember(gym: string, card: string): Promise<Member | undefined> {
    checkGymId(gym);
    const canonical = canonicalCard(card);
    const [bucket] = await this.client.getAttributes(gymFlowId(gym), members.instance(partitionOf(canonical)));
    return bucket?.[canonical];
  }

  // ----- check-ins -----
  async checkIn(gym: string, card: string, time: Date = new Date()): Promise<void> {
    checkGymId(gym);
    const entry: CheckIn = { card: canonicalCard(card), time: time.toISOString() };
    const requestId = `checkin-${randomUUID()}`; // stable across retries of this check-in
    for (let hops = 0; hops < 1000; hops++) {
      const [seg] = await this.client.getAttributes(gymFlowId(gym), logSegment);
      const segment = seg ?? 0;
      let result;
      try {
        result = await this.withRetry(() =>
          this.client.invokeRPCWithOptions(this.logFlow.appendCheckIn, segmentFlowId(gym, segment), entry, { requestId }),
        );
      } catch (e) {
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError) {
          // Segment not started yet (advance committed, start pending), or the gym left.
          await this.requireGymOpen(gym);
          await this.ensureSegment(gym, segment);
          continue;
        }
        throw e;
      }
      if (result.status === "added") return;
      // Segment full: publish the next segment number (fails if the gym left), then open it.
      await this.client.invokeRPCWithOptions(this.gymFlow.advanceLogSegment, gymFlowId(gym), segment + 1, {});
      await this.ensureSegment(gym, segment + 1);
    }
    throw new TryAgainError("check-in could not find an open log segment");
  }

  private async requireGymOpen(gym: string): Promise<void> {
    const info = await this.client.describeFlow(gymFlowId(gym));
    if (info.status !== "running") throw new GymClosedError(`gym ${gym} is closed`);
  }

  /**
   * Pages of 100 entries, newest first. Omit the token for the newest page; pass olderPageToken
   * for the next older one. Pages other than the newest never change.
   */
  async getCheckInPage(gym: string, token?: string): Promise<LogPage> {
    checkGymId(gym);
    let segment: number;
    let which: string;
    if (token === undefined) {
      const [seg] = await this.client.getAttributes(gymFlowId(gym), logSegment);
      segment = seg ?? 0;
      which = "current";
    } else {
      const m = /^(\d+):(current|\d+)$/.exec(token);
      if (!m) throw new RangeError(`bad page token: ${token}`);
      segment = Number(m[1]);
      which = m[2]!;
    }
    const flowId = segmentFlowId(gym, segment);
    let entries: CheckIn[] | undefined;
    let archivedCount: number;
    if (which === "current") {
      const [cur, a] = await this.client.getAttributes(flowId, chunks.instance("current"), archived);
      entries = cur;
      archivedCount = a ?? 0;
    } else {
      const index = Number(which);
      [entries] = await this.client.getAttributes(flowId, chunks.instance(chunkKey(index)));
      archivedCount = index; // older neighbour of archived chunk i is i-1
    }
    if (which !== "current" && entries === undefined) throw new RangeError(`page not found: ${token}`);
    const older =
      archivedCount > 0 ? `${segment}:${archivedCount - 1}` : segment > 0 ? `${segment - 1}:current` : undefined;
    const page: LogPage = { entries: [...(entries ?? [])].reverse() };
    return older === undefined ? page : { ...page, olderPageToken: older };
  }

  /** Lock conflicts are refused before the handler runs, so retrying them is safe. */
  private async withRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (e) {
        if (!(e instanceof RpcLockConflictError)) throw e;
        if (attempt >= 40) throw new TryAgainError("busy, try again");
        await sleep(Math.min(25 * (attempt + 1), 300) + Math.random() * 50);
      }
    }
  }
}
export { CHUNKS_PER_SEGMENT, FlowClosingError };

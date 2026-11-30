import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, RpcLockConflictError,
  Worker, openBlobCache, doubleCodec, stringCodec,
  type BlobCache,
} from "@superdurable/dex";
import {
  CHUNK_SIZE, PAGE_SIZE, SEGMENT_SIZE, GymFlow, LogSegmentFlow, MemberShardFlow, Registry,
  activeSegment, canonicalCard, gymFlowId, gymStatus, members, segChunks, segCount,
  segmentFlowId, shardFlowId, shardOf,
  type CheckIn, type Member, type MemberPatch,
} from "./flows.ts";

export class GymNotOpenError extends Error {}
export class MemberBusyError extends Error {} // same member updated concurrently: try again
export class MemberExistsError extends Error {}
export class MemberNotFoundError extends Error {}

export interface LogPage { readonly entries: CheckIn[]; readonly nextCursor: number | null }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gone = (e: unknown) => e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError;

/** Minimal controller: starts the Dex application and exposes every user action and read. */
export class GymController {
  private constructor(
    private readonly client: Client, private readonly worker: Worker, private readonly cache: BlobCache,
    private readonly gymFlow: GymFlow, private readonly shardFlow: MemberShardFlow, private readonly segFlow: LogSegmentFlow,
  ) {}

  static async start(serverAddress: string): Promise<GymController> {
    let client: Client | undefined;
    const shardFlow = new MemberShardFlow();
    const segFlow = new LogSegmentFlow();
    const gymFlow = new GymFlow(() => client!, shardFlow, segFlow);
    const registry = new Registry([gymFlow, shardFlow, segFlow]);
    const cache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "gym-dex-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
    catch (e) { await worker.close(); cache.close(); throw e; }
    client = new Client(registry, cache, { serverAddress });
    return new GymController(client, worker, cache, gymFlow, shardFlow, segFlow);
  }

  async stop(): Promise<void> { await this.worker.close(); await this.client.close(); this.cache.close(); }

  // ----- gym lifecycle -----
  /** Gym joins the chain. Returns false when it is already open. */
  async openGym(gym: string): Promise<boolean> {
    checkGym(gym);
    try {
      await this.client.startFlow(this.gymFlow, gymFlowId(gym), gym, { idReusePolicy: "allowIfNotRunning" });
    } catch (e) { if (e instanceof FlowAlreadyStartedError) return false; throw e; }
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if ((await this.gymState(gym)) === "open") return true;
      await sleep(100);
    }
    throw new Error(`gym ${gym} did not open in time`);
  }

  /** Gym leaves the chain: directory and log are closed as a whole. */
  async closeGym(gym: string): Promise<void> {
    await this.requireOpen(gym);
    await this.client.invokeRPC(this.gymFlow.requestClose, gymFlowId(gym));
    const r = await this.client.waitForFlow(gymFlowId(gym), 120_000);
    if (r.status !== "completed") throw new Error(`gym ${gym} close ended ${r.status}`);
  }

  async isOpen(gym: string): Promise<boolean> { return (await this.gymState(gym)) === "open"; }

  // ----- members -----
  async registerMember(gym: string, input: { cardNumber: string } & Omit<Member, "cardNumber">): Promise<Member> {
    await this.requireOpen(gym);
    const card = canonicalCard(input.cardNumber);
    const member: Member = { ...input, cardNumber: card };
    const out = await this.memberRpc(gym, card, (opts) =>
      this.client.invokeRPCWithOptions(this.shardFlow.registerMember, shardFlowId(gym, shardOf(card)), { member }, opts));
    if (out === "exists") throw new MemberExistsError(card);
    return member;
  }

  async getMember(gym: string, rawCard: string): Promise<Member | null> {
    await this.requireOpen(gym);
    const card = canonicalCard(rawCard);
    const [m] = await this.client.getAttributes(shardFlowId(gym, shardOf(card)), members.instance(card));
    return m ?? null;
  }

  /** Changes only the given fields. Throws MemberBusyError if another update of the same member keeps conflicting. */
  async updateMember(gym: string, rawCard: string, patch: MemberPatch): Promise<Member> {
    await this.requireOpen(gym);
    const card = canonicalCard(rawCard);
    const out = await this.memberRpc(gym, card, (opts) =>
      this.client.invokeRPCWithOptions(this.shardFlow.updateMember, shardFlowId(gym, shardOf(card)), { cardNumber: card, patch }, opts));
    if (out.member === null) throw new MemberNotFoundError(card);
    return out.member;
  }

  private async memberRpc<T>(gym: string, card: string, call: (o: { requestId: string; lockAttributeMapInstances: any[]; loadAttributeMapInstances: any[] }) => Promise<T>): Promise<T> {
    const opId = randomUUID(); // one logical call; reused when the outcome is unknown
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await call({ requestId: opId, lockAttributeMapInstances: [members.lock(card)], loadAttributeMapInstances: [members.load(card)] });
      } catch (e) {
        if (!(e instanceof RpcLockConflictError)) throw gone(e) ? new GymNotOpenError(gym) : e;
        await sleep(20 * 2 ** attempt * (0.5 + Math.random()));
      }
    }
    throw new MemberBusyError(card);
  }

  // ----- check-ins -----
  async checkIn(gym: string, rawCard: string, at: Date = new Date()): Promise<number> {
    // Within this process, appends of one gym queue up; other front desks (processes) contend via the Flow lock.
    const prev = this.appendQueue.get(gym) ?? Promise.resolve();
    const run = prev.then(() => this.appendCheckIn(gym, rawCard, at));
    const tail = run.then(() => undefined, () => undefined);
    this.appendQueue.set(gym, tail);
    try { return await run; } finally { if (this.appendQueue.get(gym) === tail) this.appendQueue.delete(gym); }
  }
  private readonly appendQueue = new Map<string, Promise<void>>();

  private async appendCheckIn(gym: string, rawCard: string, at: Date): Promise<number> {
    await this.requireOpen(gym);
    const card = canonicalCard(rawCard);
    const give = Date.now() + 60_000;
    while (Date.now() < give) {
      const active = await this.activeSegmentOf(gym);
      const segId = segmentFlowId(gym, active);
      await this.ensureSegment(gym, active);
      const [count] = await this.client.getAttributes(segId, segCount);
      const local = count ?? 0;
      if (local >= SEGMENT_SIZE) { await this.advance(gym, active); continue; }
      try {
        const r = await this.client.invokeRPCWithOptions(
          this.segFlow.appendCheckIn, segId, { cardNumber: card, at: at.toISOString(), expectedLocal: local },
          { requestId: `${randomUUID()}`, lockAttributeMapInstances: [], loadAttributeMapInstances: [segChunks.load(String(Math.floor(local / CHUNK_SIZE)))] });
        if (r.status === "ok") return active * SEGMENT_SIZE + r.seq!;
        if (r.status === "full") await this.advance(gym, active);
        else await sleep(Math.random() * 20); // stale: another desk appended first
      } catch (e) {
        if (e instanceof RpcLockConflictError) { await sleep(5 + Math.random() * 20); continue; }
        throw gone(e) ? new GymNotOpenError(gym) : e;
      }
    }
    throw new Error("check-in could not be appended; try again");
  }

  /** Newest first, PAGE_SIZE per page. Pass the previous page's nextCursor for older entries; omit for the newest. */
  async getCheckInPage(gym: string, cursor?: number): Promise<LogPage> {
    await this.requireOpen(gym);
    const active = await this.activeSegmentOf(gym);
    const [count] = await this.client.getAttributes(segmentFlowId(gym, active), segCount);
    const total = active * SEGMENT_SIZE + (count ?? 0);
    const hi = Math.min(cursor ?? total, total);
    const lo = Math.max(0, hi - PAGE_SIZE);
    const entries: CheckIn[] = [];
    for (let seg = Math.floor(lo / SEGMENT_SIZE); seg <= Math.floor((hi - 1) / SEGMENT_SIZE) && hi > lo; seg++) {
      const base = seg * SEGMENT_SIZE;
      const first = Math.max(lo, base) - base, last = Math.min(hi, base + SEGMENT_SIZE) - 1 - base;
      const keys: string[] = [];
      for (let c = Math.floor(first / CHUNK_SIZE); c <= Math.floor(last / CHUNK_SIZE); c++) keys.push(String(c));
      const chunks = await this.client.getAttributes(segmentFlowId(gym, seg), ...(keys.map((k) => segChunks.instance(k)) as [any, ...any[]]));
      for (const chunk of chunks as (CheckIn[] | undefined)[]) {
        for (const e of chunk ?? []) if (e.seq >= first && e.seq <= last) entries.push({ ...e, seq: base + e.seq });
      }
    }
    entries.sort((a, b) => b.seq - a.seq);
    return { entries, nextCursor: lo > 0 ? lo : null };
  }

  // ----- internals -----
  private async gymState(gym: string): Promise<string | undefined> {
    try { return (await this.client.getAttributes(gymFlowId(gym), gymStatus))[0]; }
    catch (e) { if (gone(e)) return undefined; throw e; }
  }
  private async requireOpen(gym: string): Promise<void> {
    checkGym(gym);
    if ((await this.gymState(gym)) !== "open") throw new GymNotOpenError(gym);
  }
  private async activeSegmentOf(gym: string): Promise<number> {
    return (await this.client.getAttributes(gymFlowId(gym), activeSegment))[0] ?? 0;
  }
  private async ensureSegment(gym: string, n: number): Promise<void> {
    if (n === 0) return;
    const [runIdOfGym] = [await this.runId(gym)];
    try {
      await this.client.startFlow(this.segFlow, segmentFlowId(gym, n), undefined,
        { requestId: `seg:${runIdOfGym}:${n}`, ignoreAlreadyStarted: true, idReusePolicy: "allowIfNotRunning" });
    } catch (e) { if (!(e instanceof FlowAlreadyStartedError)) throw e; }
  }
  private async runId(gym: string): Promise<string> { return (await this.client.describeFlow(gymFlowId(gym))).runId; }
  private async advance(gym: string, from: number): Promise<void> {
    await this.ensureSegment(gym, from + 1); // exists before anyone is pointed at it
    await this.client.invokeRPCWithOptions(this.gymFlow.advanceSegment, gymFlowId(gym), from,
      { requestId: `advance:${await this.runId(gym)}:${from}` });
  }
}

function checkGym(gym: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(gym)) throw new RangeError(`invalid gym id: ${gym}`);
}

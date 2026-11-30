import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, Registry, StepExecutionId, Worker, openBlobCache,
  type BlobCache, type FlowResult,
} from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuctionLotFlow, KEPT_CHUNKS, PAGE_SIZE, bidChunks, chunkOf, closingNote, invalidReason, lotStatus, totalBids,
  type Bid, type BidReceipt, type BidRequest, type EndReceipt, type LotStatus,
} from "./lot-flow.js";

export interface LotView {
  readonly lotId: string;
  readonly status: LotStatus;
  readonly closingNote?: string;
  readonly totalBidsAccepted: number;
}
export interface BidPage {
  /** Newest first. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to get the next older page; undefined when no older bid is kept. */
  readonly nextBefore?: number;
}

/** Thrown when a valid bid could not be stored right now (infrastructure busy); the caller may retry. */
export class BidTemporarilyUnavailable extends Error {}

export class AuctionController {
  private constructor(
    private readonly flow: AuctionLotFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly cache: BlobCache,
  ) {}

  static async start(serverAddress: string): Promise<AuctionController> {
    const flow = new AuctionLotFlow();
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "auction-cache-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) {
      await worker.close(); cache.close(); throw e;
    }
    return new AuctionController(flow, new Client(registry, cache, { serverAddress }), worker, cache);
  }

  async stop(): Promise<void> {
    await this.worker.close(); await this.client.close(); this.cache.close();
  }

  /** Opens a lot. Safe to repeat: the same lot ID attaches to the existing run. No Flow timeout: lots may stay open for years. */
  async openLot(lotId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, lotId, { draining: false }, {
        requestId: `open-${lotId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(lotStatus, "open"), InitialAttribute.of(totalBids, 0)],
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
  }

  /** Invalid bids are refused immediately with a reason. Valid bids are never refused because of other bidders. */
  async placeBid(lotId: string, bid: BidRequest): Promise<BidReceipt> {
    const reason = invalidReason(bid);
    if (reason) return { accepted: false, reason };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.placeBid, lotId, bid);
      } catch (e) {
        if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
          return { accepted: false, reason: "lot has ended" };
        }
        if (e instanceof FlowNotFoundError) return { accepted: false, reason: "no such lot" };
        // The 1000-message queue was momentarily full: the bid was NOT stored, so retrying cannot duplicate it.
        if (isCapacity(e) && attempt < 20) { await sleep(Math.min(50 * 2 ** attempt, 1000)); continue; }
        if (isCapacity(e)) throw new BidTemporarilyUnavailable("bid queue is full, retry");
        throw e;
      }
    }
  }

  /** Seller ends the auction. Bids accepted earlier still count. */
  async endAuction(lotId: string, closingNoteText: string): Promise<EndReceipt> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.endAuction, lotId, closingNoteText);
      } catch (e) {
        if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
          return { ended: false, reason: "lot already ended" };
        }
        if (e instanceof Error && e.constructor.name === "RpcLockConflictError" && attempt < 10) {
          await sleep(50 * (attempt + 1)); continue;
        }
        throw e;
      }
    }
  }

  async getLot(lotId: string): Promise<LotView | undefined> {
    const [status, note, total] = await this.client.getAttributes(lotId, lotStatus, closingNote, totalBids);
    if (status === undefined) return undefined;
    return { lotId, status: status as LotStatus, closingNote: note, totalBidsAccepted: total ?? 0 };
  }

  /** Newest first, 50 per page. `before` is the sequence number cursor (exclusive) from the previous page. */
  async listBids(lotId: string, before?: number): Promise<BidPage> {
    const [total0] = await this.client.getAttributes(lotId, totalBids);
    const total = total0 ?? 0;
    const hi = Math.min(before ?? total, total) - 1;
    if (hi < 0) return { bids: [] };
    const oldestKept = Math.max(0, chunkOf(Math.max(total - 1, 0)) - KEPT_CHUNKS + 1) * PAGE_SIZE;
    const lo = Math.max(hi - PAGE_SIZE + 1, oldestKept);
    if (lo > hi) return { bids: [] };
    const keys: string[] = [];
    for (let k = chunkOf(lo); k <= chunkOf(hi); k++) keys.push(String(k));
    const chunks = (await this.client.getAttributes(lotId, bidChunks.instance(keys[0]!),
      ...keys.slice(1).map((k) => bidChunks.instance(k)))) as readonly (Bid[] | undefined)[];
    const bids = chunks.flatMap((c) => c ?? []).filter((b) => b.seq >= lo && b.seq <= hi).sort((a, b) => b.seq - a.seq);
    return { bids, nextBefore: lo > oldestKept ? lo : undefined };
  }

  /** Test/ops hook: fire the 30-day timer now. */
  async expireNow(lotId: string): Promise<void> {
    const state = await this.client.getFlowState(lotId);
    const waiting = state.activeStepExecutions.find((s) => s.stepType === "CollectBids");
    if (!waiting) throw new Error("lot is not waiting for bids");
    await this.client.skipTimer(lotId, StepExecutionId.of("CollectBids", waiting.executionNumber), { conditionId: "no-bid-30-days" });
  }

  /** Terminal run status/output (retained for a limited period after close). */
  waitForEnd(lotId: string, timeoutMs: number): Promise<FlowResult> {
    return this.client.waitForFlow(lotId, timeoutMs);
  }
}

function isCapacity(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: number }).code === 8; // gRPC RESOURCE_EXHAUSTED
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

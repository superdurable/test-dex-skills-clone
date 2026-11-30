import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import {
  Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache,
  RpcLockConflictError, DexServiceError,
} from "@superdurable/dex";
import {
  AuctionLotFlow, PAGE_SIZE, RETAIN_BIDS, bidChunks, bidCount, closingNote, endedAt, lotStatus, lotTitle,
  type Bid, type BidResult, type EndResult, type LotStatus,
} from "./auction-lot-flow.js";

export interface LotView {
  readonly lotId: string;
  readonly title: string;
  /** "open" | "ended" (seller closed it) | "unsold" (30 days without bids) */
  readonly status: LotStatus;
  readonly closingNote?: string;
  readonly endedAt?: number;
  readonly totalBids: number;
}
export interface BidPage {
  readonly bids: readonly Bid[]; // newest first, at most 50
  /** Pass as `before` to get the next older page; undefined when no older bid is kept. */
  readonly olderCursor?: number;
}

/** Minimal controller: starts the process (Worker + Client) and exposes every user action and read. */
export class AuctionController {
  private constructor(
    private readonly flow: AuctionLotFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly closeAll: () => Promise<void>,
  ) {}

  static async start(serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801"): Promise<AuctionController> {
    const flow = new AuctionLotFlow();
    const registry = new Registry([flow]);
    const dir = await mkdtemp(join(tmpdir(), "auction-blobs-"));
    const blobCache = openBlobCache({ directory: dir, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) {
      await worker.close();
      blobCache.close();
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new AuctionController(flow, client, worker, async () => {
      await worker.close();
      await client.close();
      blobCache.close();
      await rm(dir, { recursive: true, force: true });
    });
  }

  async stop(): Promise<void> {
    await this.closeAll();
  }

  /** Opens a lot; the lot id is the Flow ID. Repeating the call for an existing lot is a no-op. */
  async openLot(lotId: string, title: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, lotId, { lotId, title }, {
        requestId: `open-${lotId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(lotStatus, "open"), InitialAttribute.of(lotTitle, title)],
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
  }

  /** Invalid bids come back as {accepted:false, reason}. Contention is retried, never reported as a refusal. */
  async placeBid(lotId: string, bidder: string, amount: number): Promise<BidResult> {
    const requestId = randomUUID(); // stable across retries of this one bid
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.placeBid, lotId, { bidder, amount }, { requestId });
      } catch (e) {
        if (!isBusy(e) || attempt >= 8) throw e;
        await new Promise((r) => setTimeout(r, Math.min(2000, 20 * 2 ** attempt)));
      }
    }
  }

  /** Seller ends the auction with a closing note. */
  async endAuction(lotId: string, note: string): Promise<EndResult> {
    return this.client.invokeRPCWithOptions(this.flow.endAuction, lotId, { note }, { requestId: `end-${lotId}` });
  }

  async getLot(lotId: string): Promise<LotView> {
    const [status, title, note, ended, total] = await this.client.getAttributes(
      lotId, lotStatus, lotTitle, closingNote, endedAt, bidCount,
    );
    return {
      lotId, title: title ?? "", status: (status ?? "open") as LotStatus,
      closingNote: note, endedAt: ended === undefined ? undefined : Number(ended),
      totalBids: Number(total ?? 0n),
    };
  }

  /** Newest first, 50 per page. `before` is the cursor from the previous page (a bid seq, exclusive). */
  async getBids(lotId: string, before?: number): Promise<BidPage> {
    // Count and chunks must come from one snapshot; chunk keys needed depend on the count, so
    // read the count, then read both again together for the candidate chunks and verify.
    for (let tries = 0; tries < 5; tries++) {
      const [count0] = await this.client.getAttributes(lotId, bidCount);
      const total = Number(count0 ?? 0n);
      const upper = Math.min(before ?? total, total); // exclusive
      if (upper <= 0) return { bids: [] };
      const lowest = Math.max(0, upper - PAGE_SIZE);
      const first = Math.floor(lowest / PAGE_SIZE);
      const last = Math.floor((upper - 1) / PAGE_SIZE);
      const keys = [];
      for (let i = first; i <= last; i++) keys.push(bidChunks.instance(String(i)));
      const [count1, ...chunks] = await this.client.getAttributes(lotId, bidCount, ...keys);
      if (Number(count1 ?? 0n) < upper) continue;
      const bids = chunks.flatMap((c) => c ?? []).filter((b) => b.seq >= lowest && b.seq < upper);
      bids.sort((a, b) => b.seq - a.seq);
      const oldest = bids.length ? bids[bids.length - 1].seq : upper;
      const firstKept = Math.floor(Math.max(0, Number(count1 ?? 0n) - RETAIN_BIDS) / PAGE_SIZE) * PAGE_SIZE;
      const olderCursor = bids.length > 0 && oldest > firstKept ? oldest : undefined;
      return { bids, olderCursor };
    }
    throw new Error("could not read a consistent bid page");
  }
}

function isBusy(e: unknown): boolean {
  if (e instanceof RpcLockConflictError) return true;
  // RESOURCE_EXHAUSTED (8) = Channel momentarily full; UNAVAILABLE (14) = no Worker slot in time.
  return e instanceof DexServiceError && (e.code === 8 || e.code === 14);
}

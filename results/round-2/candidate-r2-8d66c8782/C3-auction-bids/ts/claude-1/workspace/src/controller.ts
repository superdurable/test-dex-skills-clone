import { Client, IdReusePolicy, StepExecutionId, TimerId, Registry, Worker, openBlobCache, FlowNotActiveOrNotFoundError, FlowClosingError } from "@superdurable/dex";
import {
  AuctionFlow, Bid, BidResult, CHUNK_SIZE, CURRENT, EndedHow, LotState, PAGE_SIZE, RETAINED_BIDS,
  bidChunks, chunkKey, lotState,
} from "./auction-flow.js";

export interface BidsPage {
  /** Newest first, at most 50. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to get the next older page; absent on the oldest retained page. */
  readonly olderPageToken?: number;
}
export interface LotView {
  readonly lotId: string;
  readonly status: "open" | "ended";
  readonly endedHow?: EndedHow;
  readonly closingNote?: string;
  readonly totalBidsAccepted: number;
}

const flowIdFor = (lotId: string): string => `lot-${lotId}`;
const LOT_ENDED: BidResult = { accepted: false, reason: "The auction has ended." };

/** Minimal controller: starts the process and exposes every user action and read. */
export class AuctionController {
  private constructor(
    private readonly flow: AuctionFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly closeCache: () => void,
  ) {}

  static async start(serverAddress: string, blobCacheDirectory: string): Promise<AuctionController> {
    const flow = new AuctionFlow();
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) {
      await worker.close();
      cache.close();
      throw e;
    }
    const client = new Client(registry, cache, { serverAddress });
    return new AuctionController(flow, client, worker, () => cache.close());
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeCache();
  }

  /** Opens a lot. Safe to repeat for the same lot. */
  async openLot(lotId: string): Promise<void> {
    await this.client.startFlow(this.flow, flowIdFor(lotId), { lotId }, {
      requestId: `open-${lotId}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
  }

  /** Invalid bids and bids on an ended lot come back as `{accepted:false, reason}`. */
  async placeBid(lotId: string, bidder: string, amount: number): Promise<BidResult> {
    try {
      return await this.client.invokeRPC(this.flow.placeBid, flowIdFor(lotId), { bidder, amount });
    } catch (e) {
      if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) return LOT_ENDED;
      throw e;
    }
  }

  async endAuction(lotId: string, closingNote: string): Promise<BidResult> {
    try {
      return await this.client.invokeRPC(this.flow.endAuction, flowIdFor(lotId), closingNote);
    } catch (e) {
      if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) return LOT_ENDED;
      throw e;
    }
  }

  /**
   * Operator/test hook: fires the 30-day no-bid Timer of the lot's current wait at once
   * (the business duration itself stays 30 days). `waitNumber` is the AwaitBids execution number.
   */
  async skipNoBidWindow(lotId: string, waitNumber: number): Promise<void> {
    await this.client.skipTimer(flowIdFor(lotId), StepExecutionId.of("AwaitBids", waitNumber), TimerId.byConditionId("no-bid-window"));
  }

  async getLot(lotId: string): Promise<LotView | undefined> {
    const [s] = await this.client.getAttributes(flowIdFor(lotId), lotState);
    return s && toView(s);
  }

  /**
   * One page of bids, newest first. `before` is the token from the previous page
   * (a bid sequence number); omit it for the newest page.
   */
  async getBids(lotId: string, before?: number): Promise<BidsPage> {
    const flowId = flowIdFor(lotId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const [peek] = await this.client.getAttributes(flowId, lotState);
      if (!peek) return { bids: [] };
      const hi0 = Math.min(before ?? peek.bidCount, peek.bidCount);
      const lo0 = Math.max(0, hi0 - PAGE_SIZE);
      const keys = new Set<string>([CURRENT, chunkKey(chunkStart(lo0)), chunkKey(chunkStart(Math.max(lo0, hi0 - 1)))]);
      const list = [...keys];
      // State and chunks come from one read, so they are consistent with each other.
      const [state, ...chunks] = (await this.client.getAttributes(
        flowId, lotState, ...(list.map((k) => bidChunks.instance(k)) as [ReturnType<typeof bidChunks.instance>]),
      )) as unknown as [LotState, ...(Bid[] | undefined)[]];
      const hi = Math.min(before ?? state.bidCount, state.bidCount);
      const oldest = Math.max(0, state.bidCount - RETAINED_BIDS);
      const lo = Math.max(oldest, hi - PAGE_SIZE);
      if (hi <= lo) return { bids: [] };
      // The chunk that is "current" now may have been archived since the peek; the read must cover it.
      const currentStart = chunkStart(state.bidCount);
      const need = new Set([chunkStart(lo), chunkStart(hi - 1)].map((s) => (s === currentStart ? CURRENT : chunkKey(s))));
      if (![...need].every((k) => keys.has(k))) continue;
      const byKey = new Map(list.map((k, i) => [k, chunks[i]] as const));
      const found: Bid[] = [];
      for (const k of need) for (const b of byKey.get(k) ?? []) if (b.sequence >= lo && b.sequence < hi) found.push(b);
      found.sort((a, b) => b.sequence - a.sequence);
      return { bids: found, olderPageToken: lo > oldest ? lo : undefined };
    }
    throw new Error("bid history kept changing; retry");
  }
}

const chunkStart = (sequence: number): number => Math.floor(sequence / CHUNK_SIZE) * CHUNK_SIZE;

function toView(s: LotState): LotView {
  return {
    lotId: s.lotId,
    status: s.status,
    endedHow: s.endedHow,
    closingNote: s.closingNote,
    totalBidsAccepted: s.bidCount,
  };
}

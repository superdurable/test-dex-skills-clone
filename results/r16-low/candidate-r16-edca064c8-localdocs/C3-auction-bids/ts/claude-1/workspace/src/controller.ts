import { randomUUID } from "node:crypto";
import {
  Client,
  DexServiceError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  RequestTimeoutError,
  Registry,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  AuctionFlow,
  CHUNK_SIZE,
  KEEP_BIDS,
  bidChunks,
  closingNote,
  firstKeptChunk,
  lotTitle,
  outcomeAttr,
  totalBids,
  validateBid,
  type Bid,
  type BidReceipt,
  type Outcome,
} from "./auction-flow.js";

export interface LotView {
  readonly lotId: string;
  readonly title: string;
  readonly state: "open" | "ended";
  /** Only when ended. */
  readonly endedHow?: Outcome | "failed" | "canceled";
  readonly closingNote?: string;
  readonly totalBidsAccepted: number;
}
export interface BidPage {
  /** Newest first, at most 50. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to read the next (older) page; absent when there is nothing older kept. */
  readonly nextBefore?: number;
}

const RESOURCE_EXHAUSTED = 8;
const UNAVAILABLE = 14;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the Dex Worker and Client and exposes every user action. */
export class AuctionController {
  private constructor(
    private readonly flow: AuctionFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async start(options: {
    serverAddress: string;
    blobCacheDirectory: string;
    /** Test hook; production uses the 30-day default. */
    inactivityMs?: number;
  }): Promise<AuctionController> {
    const flow = options.inactivityMs === undefined ? new AuctionFlow() : new AuctionFlow(options.inactivityMs);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
    return new AuctionController(flow, client, worker, blobCache);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  /** Opens a lot. Repeating the call for the same lot is harmless. */
  public async openLot(lotId: string, title: string): Promise<void> {
    await this.client.startFlow(this.flow, lotId, { title }, { requestId: `open-${lotId}`, ignoreAlreadyStarted: true });
  }

  /**
   * Places a bid. An invalid bid is refused at once with a reason. A valid bid is only refused
   * because the lot is not open. `bidId` makes a repeated call (caller retry) count once.
   */
  public async placeBid(lotId: string, bidder: unknown, amount: unknown, bidId: string = randomUUID()): Promise<BidReceipt> {
    const reason = validateBid({ bidder, amount });
    if (reason !== undefined) {
      return { accepted: false, reason };
    }
    const input = { bidder: bidder as string, amount: amount as number, placedAt: Date.now() };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.placeBid, lotId, input, { requestId: `bid-${bidId}` });
      } catch (error: unknown) {
        if (
          error instanceof FlowNotActiveOrNotFoundError ||
          error instanceof FlowClosingError ||
          error instanceof FlowNotFoundError
        ) {
          return { accepted: false, reason: "the auction is not open" };
        }
        // A burst can fill the queue of waiting bids briefly; the same request ID makes retries safe.
        const transient =
          error instanceof RequestTimeoutError ||
          (error instanceof DexServiceError && (error.code === RESOURCE_EXHAUSTED || error.code === UNAVAILABLE));
        if (!transient || attempt >= 20) {
          throw error;
        }
        await sleep(Math.min(50 * 2 ** attempt, 2000));
      }
    }
  }

  /** The seller ends the auction. Bids accepted before this call still count. */
  public async endAuction(lotId: string, note: string): Promise<BidReceipt> {
    try {
      return await this.client.invokeRPCWithOptions(this.flow.endAuction, lotId, note, { requestId: `end-${lotId}` });
    } catch (error: unknown) {
      if (
        error instanceof FlowNotActiveOrNotFoundError ||
        error instanceof FlowClosingError ||
        error instanceof FlowNotFoundError
      ) {
        return { accepted: false, reason: "the auction has already ended" };
      }
      throw error;
    }
  }

  /** Open or ended, and how it ended. Undefined for an unknown lot. */
  public async getLot(lotId: string): Promise<LotView | undefined> {
    let info;
    try {
      info = await this.client.describeFlow(lotId);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return undefined;
      }
      throw error;
    }
    const [title, total, outcome, note] = await this.client.getAttributes(lotId, lotTitle, totalBids, outcomeAttr, closingNote);
    const base = { lotId, title: title ?? "", totalBidsAccepted: total ?? 0 };
    if (info.status === "running") {
      return { ...base, state: "open" };
    }
    const endedHow =
      info.status === "completed" ? ((outcome as Outcome | undefined) ?? "ended_by_seller") : info.status === "cancelled" ? "canceled" : "failed";
    return { ...base, state: "ended", endedHow, closingNote: note ?? "" };
  }

  /** One page of bids, newest first. Omit `before` for the newest page. */
  public async getBids(lotId: string, before?: number): Promise<BidPage> {
    const [total = 0] = await this.client.getAttributes(lotId, totalBids);
    const end = Math.min(before ?? total, total); // exclusive
    if (end <= 0) {
      return { bids: [] };
    }
    const lo = Math.max(0, end - CHUNK_SIZE);
    const keys: string[] = [];
    for (let k = Math.floor(lo / CHUNK_SIZE); k <= Math.floor((end - 1) / CHUNK_SIZE); k++) {
      keys.push(String(k));
    }
    const reads = keys.map((k) => bidChunks.instance(k)) as [ReturnType<typeof bidChunks.instance>];
    const chunks = (await this.client.getAttributes(lotId, ...reads)) as unknown as (Bid[] | undefined)[];
    const found = chunks
      .flatMap((chunk) => chunk ?? [])
      .filter((bid) => bid.seq >= lo && bid.seq < end)
      .sort((a, b) => b.seq - a.seq);
    const oldestKept = firstKeptChunk(total) * CHUNK_SIZE;
    return { bids: found, ...(lo > oldestKept ? { nextBefore: lo } : {}) };
  }
}

export { KEEP_BIDS };

import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  Registry,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  AuctionLotFlow,
  BIDS_PER_PAGE,
  bidChunks,
  bidLog,
  chunkKey,
  chunkOf,
  lotState,
  type Bid,
  type CloseResult,
  type PlaceBidResult,
} from "./auction-lot-flow.js";

const flowIdFor = (lotId: string): string => `auction-lot-${lotId}`;

export interface LotView {
  readonly lotId: string;
  readonly status: "open" | "ended";
  /** How the lot ended; absent while open. */
  readonly outcome?: "closed_by_seller" | "unsold";
  readonly closingNote?: string;
}

export interface BidPage {
  /** Newest first, at most 50. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to get the next older page; absent when nothing older is retained. */
  readonly olderPageToken?: number;
}

/**
 * Minimal controller: starts the process, triggers each user action and reads state.
 * The bid-history reads go straight to retained Attributes, so they work for ended lots too.
 */
export class AuctionController {
  private constructor(
    private readonly client: Client,
    private readonly flow: AuctionLotFlow,
    private readonly stopAll: () => Promise<void>,
  ) {}

  public static async start(serverAddress: string, blobCacheDirectory: string): Promise<AuctionController> {
    const flow = new AuctionLotFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new AuctionController(client, flow, async () => {
      await worker.close();
      await client.close();
      blobCache.close();
    });
  }

  public stop(): Promise<void> {
    return this.stopAll();
  }

  /** Opens the lot for auction. Replaying the same call attaches to the existing lot. */
  public async openLot(lotId: string, title: string): Promise<void> {
    await this.client.startFlow(this.flow, flowIdFor(lotId), { lotId, title }, {
      requestId: `open-${lotId}`,
      ignoreAlreadyStarted: true,
    });
  }

  /** A refused bid carries the reason; an accepted bid is durably queued for recording. */
  public async placeBid(lotId: string, bidder: unknown, amount: unknown): Promise<PlaceBidResult> {
    try {
      return await this.client.invokeRPC(this.flow.placeBid, flowIdFor(lotId), { bidder, amount });
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "The auction has ended." };
      }
      throw error;
    }
  }

  /** Seller ends the auction with a closing note. */
  public async closeAuction(lotId: string, note: unknown): Promise<CloseResult> {
    try {
      return await this.client.invokeRPC(this.flow.closeAuction, flowIdFor(lotId), { note });
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "The auction has already ended." };
      }
      throw error;
    }
  }

  /** Whether the lot is open or ended, and how it ended. */
  public async getLot(lotId: string): Promise<LotView | undefined> {
    const [state] = await this.client.getAttributes(flowIdFor(lotId), lotState);
    return state ? { lotId, ...state } : undefined;
  }

  /**
   * One page of bids, newest first. Omit `before` for the newest page; pass the previous
   * page's `olderPageToken` to go back. Loads only the one or two chunks the page spans.
   */
  public async getBids(lotId: string, before?: number): Promise<BidPage> {
    const flowId = flowIdFor(lotId);
    const [log] = await this.client.getAttributes(flowId, bidLog);
    if (!log) {
      return { bids: [] };
    }
    const oldestRetained = log.oldestChunk * BIDS_PER_PAGE;
    const upper = Math.min(before ?? log.nextSequence, log.nextSequence); // exclusive
    const lower = Math.max(upper - BIDS_PER_PAGE, oldestRetained);
    if (upper <= lower) {
      return { bids: [] };
    }
    const keys: string[] = [];
    for (let chunk = chunkOf(lower); chunk <= chunkOf(upper - 1); chunk++) {
      keys.push(chunkKey(chunk));
    }
    // A 50-bid page spans at most two 50-bid chunks.
    const [first, second] = keys;
    const chunks: (Bid[] | undefined)[] =
      second === undefined
        ? await this.client.getAttributes(flowId, bidChunks.instance(first!))
        : await this.client.getAttributes(flowId, bidChunks.instance(first!), bidChunks.instance(second));
    const bids = chunks
      .flatMap((chunk) => chunk ?? [])
      .filter((bid) => bid.sequence >= lower && bid.sequence < upper)
      .sort((a, b) => b.sequence - a.sequence);
    return { bids, olderPageToken: lower > oldestRetained ? lower : undefined };
  }
}

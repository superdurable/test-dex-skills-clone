import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  Registry,
  Worker,
  openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  AuctionLotFlow,
  PAGE_SIZE,
  bidChunks,
  chunkKeyFor,
  lotClosure,
  lotLedger,
  lotStatus,
  type BidResponse,
  type LotClosure,
  type RecordedBid,
} from "./auction-lot-flow.js";

export interface BidsPage {
  /** Newest first, at most 50. */
  readonly bids: readonly RecordedBid[];
  /** Pass back as `before` for the next older page; undefined when there are no older retained bids. */
  readonly olderCursor?: number;
}
export interface LotState {
  readonly status: "open" | "ended";
  /** How it ended; present when status is "ended". */
  readonly closure?: LotClosure;
  readonly totalBidsAccepted: number;
}

const flowIdFor = (lotId: string): string => `auction-lot-${lotId}`;
const LOT_ENDED: BidResponse = { accepted: false, reason: "The auction has ended." };

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class AuctionController {
  private constructor(
    private readonly flow: AuctionLotFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async start(serverAddress: string, blobCacheDirectory: string): Promise<AuctionController> {
    const flow = new AuctionLotFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    return new AuctionController(flow, new Client(registry, blobCache, { serverAddress }), worker, blobCache);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }

  /** Opens a lot for bidding. Safe to repeat for the same lot. */
  public async openLot(lotId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(lotId), { lotId }, {
        requestId: `open-${lotId}`,
        ignoreAlreadyStarted: true,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }

  /** A bidder places a bid. A refusal says why. */
  public async placeBid(lotId: string, bidder: unknown, amountUsd: unknown): Promise<BidResponse> {
    try {
      return await this.client.invokeRPC(this.flow.placeBid, flowIdFor(lotId), { bidder, amountUsd });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return LOT_ENDED;
      throw error;
    }
  }

  /** The seller ends the auction with a closing note. */
  public async endAuction(lotId: string, note: string): Promise<BidResponse> {
    try {
      return await this.client.invokeRPC(this.flow.endAuction, flowIdFor(lotId), { note });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "The auction has already ended." };
      }
      throw error;
    }
  }

  /** Open or ended, and how it ended. Works after the lot closed. */
  public async getLotState(lotId: string): Promise<LotState> {
    const [status, closure, ledger] = await this.client.getAttributes(
      flowIdFor(lotId), lotStatus, lotClosure, lotLedger,
    );
    return {
      status: status === "ended" ? "ended" : "open",
      closure,
      totalBidsAccepted: ledger?.nextSequence ?? 0,
    };
  }

  /** One page of bids, newest first. `before` is the cursor from the previous page; omit it for the newest page. */
  public async getBidsPage(lotId: string, before?: number): Promise<BidsPage> {
    const flowId = flowIdFor(lotId);
    const [ledger] = await this.client.getAttributes(flowId, lotLedger);
    if (ledger === undefined) return { bids: [] };
    const upper = Math.min(before ?? ledger.nextSequence, ledger.nextSequence); // exclusive
    const lower = Math.max(upper - PAGE_SIZE, ledger.oldestRetainedSequence); // inclusive
    if (upper <= lower) return { bids: [] };
    const keys = [...new Set([chunkKeyFor(upper - 1, ledger.nextSequence), chunkKeyFor(lower, ledger.nextSequence)])];
    const chunks = await Promise.all(
      keys.map(async (key) => (await this.client.getAttributes(flowId, bidChunks.instance(key)))[0] ?? []),
    );
    const bids = chunks
      .flat()
      .filter((bid) => bid.sequence >= lower && bid.sequence < upper)
      .sort((a, b) => b.sequence - a.sequence);
    return { bids, olderCursor: lower > ledger.oldestRetainedSequence ? lower : undefined };
  }
}

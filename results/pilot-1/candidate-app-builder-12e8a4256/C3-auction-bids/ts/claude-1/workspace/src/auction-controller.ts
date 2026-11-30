import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  Registry,
  RpcLockConflictError,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  AuctionLotFlow,
  Bid,
  BidPage,
  EndAuctionResult,
  LotOutcome,
  PAGE_SIZE,
  PlaceBidInput,
  PlaceBidResult,
  chunkKeysForPage,
  initialLotAttributes,
  lotState,
  retainedFloor,
} from "./auction-lot-flow.js";

export interface LotStatus {
  /** "open", "ended" (seller closed it) or "unsold" (30 days without a bid). */
  readonly state: LotOutcome;
  readonly closingNote?: string;
  readonly bidCount: number;
}

export interface BidsView extends LotStatus {
  /** Newest first. */
  readonly bids: readonly Bid[];
  /** Pass as `before` for the next older page. Absent on the last page. */
  readonly nextBefore?: number;
}

const flowIdFor = (lotId: string): string => `auction-lot-${lotId}`;

/** Minimal boundary between user actions and the Dex process. */
export class AuctionController {
  private constructor(
    private readonly flow: AuctionLotFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly closeBlobCache: () => void,
  ) {}

  static async start(serverAddress: string, blobCacheDirectory: string): Promise<AuctionController> {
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
    return new AuctionController(flow, client, worker, () => blobCache.close());
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeBlobCache();
  }

  /** Opens the lot. Repeating the call for the same lot is safe. */
  async openLot(lotId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(lotId), { lotId }, {
        attributes: initialLotAttributes(),
        requestId: `open-${lotId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
  }

  /** Invalid bids and bids on an ended lot come back as `accepted: false` with the reason. */
  async placeBid(lotId: string, bid: PlaceBidInput): Promise<PlaceBidResult> {
    try {
      return await this.client.invokeRPC(this.flow.placeBid, flowIdFor(lotId), bid);
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "lot-not-open" };
      }
      throw error;
    }
  }

  async endAuction(lotId: string, closingNote: string): Promise<EndAuctionResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.endAuction, flowIdFor(lotId), { closingNote });
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError && attempt < 8) {
          await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const status = await this.getLotStatus(lotId);
          return { ended: false, outcome: status.state };
        }
        throw error;
      }
    }
  }

  /** Works while the lot is open and after it has ended. Throws FlowNotFoundError for an unknown lot. */
  async getLotStatus(lotId: string): Promise<LotStatus> {
    const [state, note, count] = await this.client.getAttributes(
      flowIdFor(lotId),
      lotState.outcome,
      lotState.closingNote,
      lotState.recordedBidCount,
    );
    return { state: (state ?? "open") as LotOutcome, closingNote: note, bidCount: count ?? 0 };
  }

  /** Newest 50 bids when `before` is omitted, otherwise the 50 bids older than `before`. */
  async getBids(lotId: string, before?: number): Promise<BidsView> {
    const flowId = flowIdFor(lotId);
    if (before === undefined) {
      const [state, note, count, newest] = await this.client.getAttributes(
        flowId,
        lotState.outcome,
        lotState.closingNote,
        lotState.recordedBidCount,
        lotState.newestBids,
      );
      const bids = [...(newest ?? [])].reverse().slice(0, PAGE_SIZE);
      const oldest = bids.length > 0 ? bids[bids.length - 1].seq : 0;
      const view = { state: (state ?? "open") as LotOutcome, closingNote: note, bidCount: count ?? 0, bids };
      return oldest > retainedFloor(count ?? 0) ? { ...view, nextBefore: oldest } : view;
    }
    const page: BidPage = await this.client.invokeRPCWithOptions(
      this.flow.getBidPage,
      flowId,
      { before },
      { loadAttributeMapInstances: chunkKeysForPage(before).map((key) => lotState.bidChunks.load(key)) },
    );
    const status = await this.getLotStatus(lotId);
    return { ...status, ...page };
  }
}

export { FlowNotFoundError };

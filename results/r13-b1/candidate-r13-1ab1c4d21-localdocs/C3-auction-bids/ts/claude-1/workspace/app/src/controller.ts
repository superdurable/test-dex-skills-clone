import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, DexServiceError,
  IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  AuctionFlow, PAGE_SIZE, RETAINED_BIDS, chunkKey, lotChunks, lotMeta, lotStatus, lotTail,
  type Bid, type BidRequest, type BidResult, type EndResult, type LotStatus,
} from "./auction-flow.js";

export interface BidsPage {
  readonly status: LotStatus;
  readonly bids: readonly Bid[];      // newest first, at most 50
  readonly nextCursor?: number;       // pass back for the next older page; absent = no older bids kept
}

const GRPC_RESOURCE_EXHAUSTED = 8; // gRPC status codes carried by DexServiceError.code
const GRPC_UNAVAILABLE = 14;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class AuctionController {
  private constructor(
    private readonly flow: AuctionFlow, private readonly client: Client,
    private readonly worker: Worker, private readonly closeCache: () => void,
  ) {}

  static async start(serverAddress: string, blobCacheDirectory: string): Promise<AuctionController> {
    const flow = new AuctionFlow();
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) { await worker.close(); cache.close(); throw e; }
    const client = new Client(registry, cache, { serverAddress });
    return new AuctionController(flow, client, worker, () => cache.close());
  }

  async stop(): Promise<void> {
    await this.worker.close(); await this.client.close(); this.closeCache();
  }

  /** Opens a lot. Retrying with the same lotId is safe. */
  async openLot(lotId: string): Promise<void> {
    try {
      await this.client.startFlow(this.flow, lotId, { lotId }, {
        requestId: `open-${lotId}`, ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(lotStatus, { state: "open" })],
      });
    } catch (e) { if (!(e instanceof FlowAlreadyStartedError)) throw e; }
  }

  /** Place a bid. Invalid or late bids come back as accepted:false with a reason. */
  async placeBid(lotId: string, bid: BidRequest): Promise<BidResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.placeBid, lotId, bid);
      } catch (e) {
        if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
          return { accepted: false, reason: "the auction has ended" };
        }
        // Transient pressure (e.g. a burst filling the Channel, or no free Worker): retry, never drop.
        const transient = e instanceof DexServiceError && (e.code === GRPC_RESOURCE_EXHAUSTED || e.code === GRPC_UNAVAILABLE);
        if (!transient || attempt >= 60) throw e;
        await sleep(Math.min(50 * 2 ** attempt, 1000));
      }
    }
  }

  async endAuction(lotId: string, note: string): Promise<EndResult> {
    try {
      return await this.client.invokeRPC(this.flow.endAuction, lotId, { note });
    } catch (e) {
      if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
        return { ended: false, reason: "the auction has already ended" };
      }
      throw e;
    }
  }

  async getStatus(lotId: string): Promise<LotStatus> {
    const [status] = await this.client.getAttributes(lotId, lotStatus);
    return status ?? { state: "open" };
  }

  /** Newest first, 50 per page. Start with no cursor; pass `nextCursor` to go back in time. */
  async getBids(lotId: string, cursor?: number): Promise<BidsPage> {
    const [status, meta, tail] = await this.client.getAttributes(lotId, lotStatus, lotMeta, lotTail);
    const total = meta?.total ?? 0;
    const tailBids = tail ?? [];
    const archived = total - tailBids.length;
    const top = Math.min(cursor === undefined ? total : cursor - 1, total); // newest seq on this page
    // Chunks older than the newest RETAINED_CHUNKS are dropped by the Flow.
    const oldestRetained = Math.max(1, archived - RETAINED_BIDS + 1);
    const bottom = Math.max(oldestRetained, top - PAGE_SIZE + 1);
    const bids: Bid[] = [];
    if (top >= bottom) {
      const firstChunk = Math.floor((bottom - 1) / PAGE_SIZE);
      const lastChunk = Math.floor((Math.min(top, archived) - 1) / PAGE_SIZE);
      const reads = [];
      for (let i = firstChunk; i <= lastChunk && Math.min(top, archived) >= 1; i++) reads.push(lotChunks.instance(chunkKey(i)));
      const chunks = reads.length ? await this.client.getAttributes(lotId, ...(reads as [typeof reads[0]])) : [];
      const all = [...chunks.flatMap((c) => (c as Bid[] | undefined) ?? []), ...tailBids];
      for (const b of all) if (b.seq >= bottom && b.seq <= top) bids.push(b);
      bids.sort((a, b) => b.seq - a.seq);
    }
    const hasOlder = top >= 1 && bottom > oldestRetained;
    return { status: status ?? { state: "open" }, bids, nextCursor: hasOlder ? bottom : undefined };
  }
}

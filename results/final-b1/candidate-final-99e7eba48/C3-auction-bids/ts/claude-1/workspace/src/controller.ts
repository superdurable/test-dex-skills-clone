import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  Registry,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  AuctionLotFlow,
  PAGE_SIZE,
  archivedChunkKey,
  bidChunks,
  lotCounters,
  lotStatus,
  CURRENT_CHUNK,
  type Bid,
  type BidReceipt,
  type LotStatus,
} from "./auction-lot-flow.js";

export interface BidPage {
  readonly status: LotStatus;
  readonly totalBidsAccepted: number;
  /** At most 50 bids, newest first. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to get the next older page; undefined when no older bid is retained. */
  readonly olderPageToken?: number;
}

export interface AuctionController {
  openLot(lotId: string): Promise<void>;
  placeBid(lotId: string, bidder: unknown, amountUsd: unknown): Promise<BidReceipt>;
  endAuction(lotId: string, closingNote: string): Promise<BidReceipt>;
  /** Status and one page of bids, newest first. `before` is the olderPageToken of the previous page. */
  getLot(lotId: string, before?: number): Promise<BidPage | undefined>;
  readonly client: Client;
  readonly flow: AuctionLotFlow;
  stop(): Promise<void>;
}

export async function startAuctionApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
}): Promise<AuctionController> {
  const flow = new AuctionLotFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 1 << 30 });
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

  const closedReceipt: BidReceipt = { accepted: false, reason: "The auction has ended." };
  const isClosed = (e: unknown) => e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError;

  async function getLot(lotId: string, before?: number): Promise<BidPage | undefined> {
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        let upper = before;
        if (upper === undefined) {
          const [counters] = await client.getAttributes(lotId, lotCounters);
          upper = counters?.nextSequence ?? 0;
        }
        const low = Math.max(0, upper - PAGE_SIZE);
        const keys: string[] = [];
        for (let n = Math.floor(low / PAGE_SIZE); n <= Math.floor(Math.max(upper - 1, 0) / PAGE_SIZE); n++) {
          keys.push(archivedChunkKey(n));
        }
        // One call reads status, counters, the open chunk, and the archived chunks the page needs.
        const [status, counters, current, ...archived] = await client.getAttributes(
          lotId,
          lotStatus,
          lotCounters,
          bidChunks.instance(CURRENT_CHUNK),
          ...keys.map((k) => bidChunks.instance(k)),
        );
        const next = counters?.nextSequence ?? 0;
        if (before === undefined && next !== upper) continue; // a batch landed between the two reads
        const oldest = counters?.oldestRetainedSequence ?? 0;
        const lo = Math.max(low, oldest);
        const bids = [...(current ?? []), ...archived.flatMap((c) => c ?? [])]
          .filter((b) => b.sequence >= lo && b.sequence < upper)
          .sort((a, b) => b.sequence - a.sequence);
        return {
          status: status ?? { state: "open" },
          totalBidsAccepted: next,
          bids,
          olderPageToken: lo > oldest ? lo : undefined,
        };
      }
      throw new Error(`lot ${lotId} changed too quickly to read a consistent page`);
    } catch (e) {
      if (e instanceof FlowNotFoundError) return undefined;
      throw e;
    }
  }

  return {
    client,
    flow,
    async openLot(lotId) {
      await client.startFlow(flow, lotId, { lotId }, {
        requestId: `open-${lotId}`,
        idReusePolicy: IdReusePolicy.DISALLOW,
        ignoreAlreadyStarted: true,
      });
    },
    async placeBid(lotId, bidder, amountUsd) {
      try {
        return await client.invokeRPC(flow.placeBid, lotId, { bidder, amountUsd });
      } catch (e) {
        if (isClosed(e)) return closedReceipt;
        throw e;
      }
    },
    async endAuction(lotId, closingNote) {
      try {
        return await client.invokeRPC(flow.endAuction, lotId, { note: closingNote });
      } catch (e) {
        if (isClosed(e)) return { accepted: false, reason: "The auction has already ended." };
        throw e;
      }
    },
    getLot,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}

/** A minimal controller: open a lot, bid, end it, and read its status and bid pages. */

import {
  Client,
  DexServiceError,
  FlowAlreadyStartedError,
  Registry,
  WorkerInvocationError,
  openBlobCache,
} from "@superdurable/dex";

import {
  AuctionLotFlow,
  CURRENT_CHUNK,
  archivedChunkKey,
  bidChunks,
  lotState,
  type LotOutcome,
  type BidRequest,
  type Lot,
  type RecordedBid,
} from "./auction-lot-flow.js";

export interface BidPage {
  readonly bids: readonly RecordedBid[];
  /** Empty when there is no older kept page. */
  readonly nextPageToken: string;
}

const GRPC_RESOURCE_EXHAUSTED = 8;

export type BidResult = { readonly accepted: true } | { readonly accepted: false; readonly reason: string };

export class AuctionLotController {
  public constructor(
    private readonly client: Client,
    private readonly flow: AuctionLotFlow,
  ) {}

  /** Opens one auction per lot; opening the same lot again starts nothing new. */
  public async openLot(lot: Lot): Promise<string> {
    const flowId = lotFlowId(lot.lotId);
    try {
      await this.client.startFlow(this.flow, flowId, lot);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns the refusal reason for an invalid bid. */
  public async placeBid(lotId: string, bid: BidRequest): Promise<BidResult> {
    let delayMs = 50;
    for (;;) {
      try {
        await this.client.invokeRPC(this.flow.placeBid, lotFlowId(lotId), bid);
        return { accepted: true };
      } catch (error) {
        if (error instanceof WorkerInvocationError) {
          return { accepted: false, reason: error.message };
        }
        if (!(error instanceof DexServiceError && error.code === GRPC_RESOURCE_EXHAUSTED &&
              error.detail.includes("limits.maxChannelMessages"))) {
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
        delayMs = Math.min(1000, delayMs * 2);
      }
    }
  }

  public async endAuction(lotId: string, note: string): Promise<void> {
    await this.client.invokeRPC(this.flow.endAuction, lotFlowId(lotId), { note });
  }

  public async readStatus(lotId: string): Promise<{ status: string | undefined; closingNote: string | undefined }> {
    const flowId = lotFlowId(lotId);
    const { status } = await this.client.describeFlow(flowId);
    if (status !== "completed") {
      return { status: status === "running" ? "open" : status, closingNote: undefined };
    }
    const outcome = (await this.client.waitForFlow(flowId)).singleOutput<LotOutcome>();
    return { status: outcome.outcome, closingNote: outcome.outcome === "ended-by-seller" ? outcome.note : undefined };
  }

  /** Reads one page newest first; "" is the newest page. A dropped page reads as empty. */
  public async readBidPage(lotId: string, pageToken: string): Promise<BidPage> {
    const key = pageToken === "" ? CURRENT_CHUNK : pageToken;
    const [state, chunk] = await this.client.getAttributes(lotFlowId(lotId), lotState, bidChunks.instance(key));
    if (state === undefined || chunk === undefined) {
      return { bids: [], nextPageToken: "" };
    }
    const chunkIndex = key === CURRENT_CHUNK ? state.currentChunkIndex : Number(key);
    const olderIndex = chunkIndex - 1;
    const nextPageToken = olderIndex >= state.oldestKeptChunk ? archivedChunkKey(olderIndex) : "";
    return { bids: [...chunk.bids].reverse(), nextPageToken };
  }
}

export function lotFlowId(lotId: string): string {
  return `auction-lot-${lotId}`;
}

export function newAuctionLotController(serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801"): AuctionLotController {
  const flow = new AuctionLotFlow();
  const cache = openBlobCache({ directory: ".dex-blob-cache/auction-lots", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new AuctionLotController(client, flow);
}

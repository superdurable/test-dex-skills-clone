import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, Registry, StepExecutionId, TimerId, Worker, openBlobCache, type BlobCache,
} from "@superdurable/dex";
import {
  AuctionLotFlow, validateBid,
  type BidPage, type CloseLotResult, type PlaceBidResult,
} from "./auction-lot-flow.js";

export type LotView = BidPage | { readonly status: "not-found" };

/** Minimal boundary: starts Dex, triggers every user action, reads state. No UI, no HTTP. */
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
    const worker = new Worker(registry, blobCache, { serverAddress, pull: { maxConcurrentTasks: 64 } });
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

  /** Opens a lot. Idempotent per lot ID. */
  public async openLot(lotId: string): Promise<"opened" | "already-exists"> {
    try {
      await this.client.startFlow(this.flow, lotFlowId(lotId), { lotId }, {
        requestId: `open-${lotId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return "opened";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return "already-exists";
      }
      throw error;
    }
  }

  /**
   * Places a bid. An invalid bid is refused immediately with the reason; the Flow is not touched.
   * `bidId` makes a retry after an unknown outcome record the bid at most once.
   */
  public async placeBid(lotId: string, bidder: string, amount: number, bidId?: string): Promise<PlaceBidResult> {
    const bid = { bidder, amount };
    const invalid = validateBid(bid);
    if (invalid !== undefined) {
      return { accepted: false, reason: invalid };
    }
    try {
      return await this.client.invokeRPCWithOptions(
        this.flow.placeBid, lotFlowId(lotId), bid,
        bidId === undefined ? {} : { requestId: `bid-${lotId}-${bidId}` },
      );
    } catch (error: unknown) {
      return { accepted: false, reason: refusalForClosedLot(error) };
    }
  }

  /** Seller ends the auction with a closing note. Bids accepted earlier still count. */
  public async closeLot(lotId: string, note: string): Promise<CloseLotResult> {
    try {
      return await this.client.invokeRPC(this.flow.closeLot, lotFlowId(lotId), { note });
    } catch (error: unknown) {
      return { accepted: false, reason: refusalForClosedLot(error) };
    }
  }

  /** Newest-first page of 50 bids plus open/ended state. Pass `nextPageToken` for older bids. */
  public async getLot(lotId: string, pageToken = ""): Promise<LotView> {
    try {
      return await this.client.invokeRPC(this.flow.getBidPage, lotFlowId(lotId), pageToken);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return { status: "not-found" };
      }
      throw error;
    }
  }

  /** Waits (bounded) until the lot has ended, for callers and tests. */
  public async waitUntilEnded(lotId: string, timeoutMs: number): Promise<void> {
    await this.client.waitForFlow(lotFlowId(lotId), timeoutMs);
  }

  /** Operator/test hook: makes the 30-day inactivity timer fire now. */
  public async expireInactivityTimerNow(lotId: string): Promise<void> {
    const state = await this.client.getFlowState(lotFlowId(lotId));
    const waiting = state.activeStepExecutions.find((step) => step.stepType === "AwaitActivity");
    if (waiting === undefined) {
      throw new Error(`lot ${lotId} is not waiting for bids`);
    }
    await this.client.skipTimer(
      lotFlowId(lotId),
      StepExecutionId.of("AwaitActivity", waiting.executionNumber),
      TimerId.byConditionId("inactivity"),
    );
  }
}

function lotFlowId(lotId: string): string {
  return `auction-lot-${lotId}`;
}

function refusalForClosedLot(error: unknown): string {
  if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError || error instanceof FlowNotFoundError) {
    return "The auction has ended or does not exist.";
  }
  throw error;
}

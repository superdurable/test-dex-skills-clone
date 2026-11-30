import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { status } from "@grpc/grpc-js";
import {
  Client, DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  AuctionFlow, BID_RETENTION, INACTIVITY_MS, PAGE_SIZE, auctionState, bids, publicStatus, validateBid,
} from "./auction.js";
import type { AuctionState, AuctionStatus, Bid, BidResult, CloseResult } from "./auction.js";

export interface BidPage {
  bids: Bid[];
  nextCursor: number | null;
}

async function retryMutation<T>(call: () => Promise<T>): Promise<T> {
  let backoffMs = 10;
  let transportRetriesLeft = 4;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      const transportFailure = error instanceof DexServiceError &&
        (error.code === status.UNAVAILABLE || error.code === status.DEADLINE_EXCEEDED);
      if (!(error instanceof RpcLockConflictError)) {
        if (!transportFailure || transportRetriesLeft === 0) throw error;
        transportRetriesLeft -= 1;
      }
      await delay(backoffMs + Math.random() * backoffMs);
      backoffMs = Math.min(backoffMs * 2, 500);
    }
  }
}

export class AuctionController {
  constructor(
    private readonly client: Client,
    private readonly flow: AuctionFlow,
    private readonly inactivityMs = INACTIVITY_MS,
  ) {
    if (!Number.isSafeInteger(inactivityMs) || inactivityMs <= 0 || inactivityMs > INACTIVITY_MS) {
      throw new RangeError("The inactivity interval must be between 1 ms and 30 days.");
    }
  }

  async startAuction(auctionId: string, requestId: string = randomUUID()): Promise<string> {
    const initialState: AuctionState = {
      bidCount: 0,
      inactivityMs: this.inactivityMs,
      deadline: Date.now() + this.inactivityMs,
    };
    return retryMutation(() => this.client.startFlow(this.flow, auctionId, undefined, {
      attributes: [InitialAttribute.of(auctionState, initialState)],
      timeoutMs: 0,
      idReusePolicy: IdReusePolicy.DISALLOW,
      requestId: `start:${requestId}`,
      ignoreAlreadyStarted: true,
      configOverride: { stepDurability: "sync" },
    }));
  }

  async placeBid(auctionId: string, input: unknown, requestId: string = randomUUID()): Promise<BidResult> {
    const details = validateBid(input);
    if ("reason" in details) return details;

    return this.mutate(auctionId, () =>
      this.client.invokeRPCWithOptions(this.flow.placeBid, auctionId, details, { requestId: `bid:${requestId}` }),
    );
  }

  async closeAuction(auctionId: string, note: string, requestId: string = randomUUID()): Promise<CloseResult> {
    if (typeof note !== "string") throw new TypeError("The closing note must be a string.");

    return this.mutate(auctionId, () =>
      this.client.invokeRPCWithOptions(this.flow.closeAuction, auctionId, { note }, { requestId: `close:${requestId}` }),
    );
  }

  async getStatus(auctionId: string): Promise<AuctionStatus> {
    const now = Date.now();
    return publicStatus(await this.getState(auctionId), now);
  }

  async listBids(auctionId: string, before?: number): Promise<BidPage> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new RangeError("The cursor must be a positive bid sequence.");
    }

    // Pin the page's upper bound before selecting its map instances.
    const { bidCount } = await this.getState(auctionId);
    const newest = Math.min(bidCount, before === undefined ? bidCount : before - 1);
    const first = Math.max(1, newest - PAGE_SIZE + 1);
    if (newest < first) return { bids: [], nextCursor: null };

    const count = newest - first + 1;
    const keys = Array.from({ length: count }, (_, i) => bids.instance(String(newest - i)));
    const [snapshot, ...records] = await this.client.getAttributes(auctionId, auctionState, ...keys);
    const oldestRetained = Math.max(1, requireState(snapshot).bidCount - BID_RETENTION + 1);
    const page: Bid[] = [];
    for (const [index, record] of records.entries()) {
      if (newest - index < oldestRetained) break;
      if (!record) throw new Error("A retained bid is missing.");
      page.push(record);
    }

    return { bids: page, nextCursor: first > oldestRetained ? first : null };
  }

  private async getState(auctionId: string): Promise<AuctionState> {
    const [state] = await this.client.getAttributes(auctionId, auctionState);
    return requireState(state);
  }

  private async mutate<T>(auctionId: string, call: () => Promise<T>): Promise<T | {
    accepted: false;
    reason: "auction_ended";
    end: NonNullable<AuctionState["end"]>;
  }> {
    try {
      return await retryMutation(call);
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError ||
          error instanceof FlowNotFoundError) {
        const current = await this.getStatus(auctionId);
        if (current.status === "ended") {
          return { accepted: false, reason: "auction_ended", end: current.end };
        }
      }
      throw error;
    }
  }
}

function requireState(state: AuctionState | undefined): AuctionState {
  if (!state) throw new Error("The run has no auction state.");
  return state;
}

export interface AuctionApplicationOptions {
  serverAddress: string;
  cacheDirectory: string;
  runWorker?: boolean;
  /** Override the production interval for local verification. */
  inactivityMs?: number;
}

export async function openAuctionApplication(options: AuctionApplicationOptions) {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: options.cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const client = new Client(registry, cache, { serverAddress: options.serverAddress });
  const worker = options.runWorker ? new Worker(registry, cache, {
    serverAddress: options.serverAddress,
    pull: { maxConcurrentTasks: 8 },
  }) : undefined;

  const close = async () => {
    try {
      await worker?.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  };

  try {
    const controller = new AuctionController(client, flow, options.inactivityMs);
    if (worker) {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    }
    return { controller, close };
  } catch (error) {
    await close();
    throw error;
  }
}

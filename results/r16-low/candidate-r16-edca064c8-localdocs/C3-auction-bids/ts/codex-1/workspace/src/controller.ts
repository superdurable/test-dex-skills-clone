import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { status } from "@grpc/grpc-js";
import {
  AttributeMatch, Client, DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError,
  Registry, RequestTimeoutError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  AuctionFlow, INACTIVITY_MS, PAGE_SIZE, RETAINED_BIDS, bidLog, bidSlot, receipts, state,
  validateBid, validateNote,
  type AuctionState, type Bid, type BidInput, type Command, type Ending,
} from "./auction.js";

type Refusal = { accepted: false; reason: string };
type BidResult = Refusal | { accepted: true; requestId: string; sequence?: number };
type CloseResult = Refusal | { accepted: true; ending: Ending };
export interface BidPage {
  bids: Bid[];
  nextBefore: number | null;
}

const ended: Refusal = { accepted: false, reason: "The auction has ended." };

function isClosed(error: unknown): boolean {
  return error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError;
}

function hasCode(error: unknown, code: status): boolean {
  return error instanceof DexServiceError && error.code === code;
}

export class AuctionController {
  constructor(private readonly client: Client, private readonly flow: AuctionFlow) {}

  start(auctionId: string): Promise<string> {
    return this.client.startFlow(this.flow, auctionId, undefined, {
      requestId: "start-auction",
      ignoreAlreadyStarted: true,
      configOverride: { stepDurability: "sync" },
    });
  }

  async bid(auctionId: string, bid: BidInput, requestId: string = randomUUID()): Promise<BidResult> {
    const reason = validateBid(bid?.bidder, bid?.amount);
    if (reason) return { accepted: false, reason };

    const refused = await this.submit(auctionId, {
      kind: "bid", requestId, bidder: bid.bidder, amount: bid.amount,
    });
    if (!refused) {
      try {
        const sequence = await this.client.waitForAttributeMatch(
          auctionId, receipts, requestId, AttributeMatch.greaterThan(0), { requestTimeoutMs: 3_000 },
        );
        return { accepted: true, sequence, requestId };
      } catch (error) {
        if (!isClosed(error) && !(error instanceof RequestTimeoutError) &&
            !hasCode(error, status.RESOURCE_EXHAUSTED) && !hasCode(error, status.UNAVAILABLE)) {
          throw error;
        }
      }
    }

    for (let attempt = 0; ; attempt++) {
      const [auction, sequence] = await this.client.getAttributes(auctionId, state, receipts.instance(requestId));
      if (sequence !== undefined && sequence > 0) return { accepted: true, sequence, requestId };
      // A successful enqueue writes a marker. The only deletion is eviction of an accepted bid.
      if (!refused && sequence === undefined) return { accepted: true, requestId };
      if (refused || auction?.ending) return refused ?? ended;
      await this.waitForResult(auctionId, requestId, attempt);
    }
  }

  async close(auctionId: string, note: string, requestId: string = randomUUID()): Promise<CloseResult> {
    const reason = validateNote(note);
    if (reason) return { accepted: false, reason };

    const refused = await this.submit(auctionId, { kind: "close", requestId, note });
    for (let attempt = 0; ; attempt++) {
      const [auction] = await this.client.getAttributes(auctionId, state);
      if (auction?.ending && auction.closeRequestId === requestId) {
        return { accepted: true, ending: auction.ending };
      }
      if (refused || auction?.ending) return refused ?? ended;
      await this.waitForResult(auctionId, requestId, attempt);
    }
  }

  async status(auctionId: string): Promise<{
    status: "open" | "ended";
    totalBids: number;
    idleDeadline: number;
    ending?: Ending;
  }> {
    const auction = await this.readState(auctionId);
    return {
      status: auction.ending ? "ended" : "open",
      totalBids: auction.totalBids,
      idleDeadline: auction.idleDeadline,
      ending: auction.ending,
    };
  }

  async bids(auctionId: string, before?: number): Promise<BidPage> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
      throw new RangeError("The before cursor must be a positive integer.");
    }
    const initial = await this.readState(auctionId);
    const newest = Math.min(initial.totalBids, before === undefined ? initial.totalBids : before - 1);
    const oldest = Math.max(1, initial.totalBids - RETAINED_BIDS + 1, newest - PAGE_SIZE + 1);
    if (newest < oldest) return { bids: [], nextBefore: null };

    const reads = Array.from({ length: newest - oldest + 1 }, (_, offset) => bidLog.instance(bidSlot(newest - offset)));
    const [auction, ...rows] = await this.client.getAttributes(auctionId, state, ...reads);
    if (!auction) throw new Error("The auction state is missing.");
    const oldestRetained = Math.max(1, auction.totalBids - RETAINED_BIDS + 1);
    const bids: Bid[] = [];
    for (const [offset, row] of rows.entries()) {
      const expected = newest - offset;
      if (expected < oldestRetained) break;
      if (row?.sequence !== expected) throw new Error(`Missing retained bid ${expected}.`);
      const { bidder, amount, sequence, acceptedAt } = row;
      bids.push({ bidder, amount, sequence, acceptedAt });
    }
    const last = bids.at(-1);
    return { bids, nextBefore: last && last.sequence > oldestRetained ? last.sequence : null };
  }

  private async readState(auctionId: string): Promise<AuctionState> {
    const [auction] = await this.client.getAttributes(auctionId, state);
    if (auction) return auction;
    const info = await this.client.describeFlow(auctionId);
    if (info.flowType !== this.flow.getFlowType()) throw new Error(`${auctionId} is not an auction.`);
    if (info.status !== "running") {
      const [finalState] = await this.client.getAttributes(auctionId, state);
      if (finalState) return finalState;
      throw new Error(`Auction ${auctionId} has no readable auction state (Dex status: ${info.status}).`);
    }
    return { totalBids: 0, idleDeadline: info.startedAt.getTime() + INACTIVITY_MS };
  }

  private async submit(auctionId: string, command: Command): Promise<Refusal | undefined> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(command.requestId)) {
      throw new TypeError("The request ID must be 1–64 letters, digits, underscores, or hyphens.");
    }
    const retryUntil = Date.now() + 30_000;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.client.invokeRPCWithOptions(this.flow.submit, auctionId, command, {
          requestId: "action-" + command.requestId,
          loadAttributeMapInstances: [receipts.load(command.requestId)],
        });
        return result.queued ? undefined : { accepted: false, reason: result.reason };
      } catch (error) {
        if (isClosed(error)) return ended;
        // A full queue creates backpressure. Keep the same ID across an ambiguous transport retry.
        const transient = (hasCode(error, status.UNAVAILABLE) || hasCode(error, status.DEADLINE_EXCEEDED)) &&
          Date.now() < retryUntil;
        if (!transient && !hasCode(error, status.RESOURCE_EXHAUSTED)) {
          throw new Error(`Unable to confirm request ${command.requestId}.`, { cause: error });
        }
        await delay(Math.min(250, 5 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random()));
      }
    }
  }

  private async waitForResult(auctionId: string, requestId: string, attempt: number): Promise<void> {
    if (attempt % 20 === 19) {
      const info = await this.client.describeFlow(auctionId);
      if (info.status !== "running" && info.status !== "completed") {
        throw new Error(`Auction ${auctionId} is ${info.status}. Request ${requestId} is unconfirmed.`);
      }
    }
    await delay(Math.min(1_000, 20 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random()));
  }
}

export async function openAuctionApplication(
  serverAddress: string,
  cacheDirectory: string,
  runWorker = true,
) {
  const flow = new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const client = new Client(registry, cache, { serverAddress });
  const worker = runWorker ? new Worker(registry, cache, { serverAddress }) : undefined;
  async function stop() {
    try {
      await worker?.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  }
  try {
    if (worker) {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { controller: new AuctionController(client, flow), stop };
}

const usage = `Usage: npm start -- <command> [auction ID] [arguments]
  worker
  start  <auction ID>
  bid    <auction ID> <bidder> <USD amount> [request ID]
  close  <auction ID> <note> [request ID]
  status <auction ID>
  bids   <auction ID> [before cursor]`;

async function main(): Promise<void> {
  const [action, id, first, second, third] = process.argv.slice(2);
  if (!action || action === "help" || action === "--help") {
    console.log(usage);
    return;
  }
  if (action !== "worker" && (!id || !["start", "bid", "close", "status", "bids"].includes(action))) {
    throw new Error(usage);
  }

  const address = process.env.DEX_ADDRESS ?? "127.0.0.1:8801";
  const cacheDirectory = process.env.DEX_CACHE_DIR ?? `.dex-auction/cache-${process.pid}`;
  const { controller, stop } = await openAuctionApplication(address, cacheDirectory, action === "worker");
  try {
    if (action === "worker") {
      console.log(`Auction worker ready (PID ${process.pid})`);
      await new Promise<void>(done => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
      return;
    }

    let result: unknown;
    switch (action) {
      case "start": result = { runId: await controller.start(id) }; break;
      case "bid": result = await controller.bid(id, { bidder: first, amount: Number(second) }, third); break;
      case "close": result = await controller.close(id, first, second); break;
      case "status": result = await controller.status(id); break;
      case "bids": result = await controller.bids(id, first === undefined ? undefined : Number(first)); break;
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

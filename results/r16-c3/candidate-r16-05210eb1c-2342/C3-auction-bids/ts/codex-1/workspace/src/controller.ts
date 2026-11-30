import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  FlowClosingError, FlowNotActiveOrNotFoundError, InitialAttribute, RpcLockConflictError,
  type Client, type Context, type RPCResult,
} from "@superdurable/dex";
import {
  PAGE_SIZE, RETAINED_BIDS, auctionState, bidSlots, slotFor, validateBid,
  type AuctionEnding, type AuctionFlow, type Bid, type BidInput, type BidResult,
  type CloseResult,
} from "./auction-flow.js";

export type AuctionStatus = { readonly totalBids: number } & (
  | { readonly status: "open"; readonly expiresAt: number }
  | { readonly status: "ended"; readonly ending: AuctionEnding }
);

export interface BidPage {
  readonly bids: readonly Bid[];
  readonly nextBefore: number | null;
}

export class AuctionController {
  constructor(private readonly client: Client, private readonly flow: AuctionFlow) {}

  async startAuction(auctionId: string, requestId: string = randomUUID()) {
    if (!auctionId.trim()) throw new TypeError("An auction ID is required.");
    const runId = await this.client.startFlow(this.flow, auctionId, undefined, {
      requestId,
      ignoreAlreadyStarted: true,
      attributes: [InitialAttribute.of(auctionState, this.flow.initialState())],
    });
    return { auctionId, runId };
  }

  async placeBid(auctionId: string, input: BidInput, requestId: string = randomUUID()): Promise<BidResult> {
    const validation = validateBid(input);
    if ("errors" in validation) {
      return { accepted: false, reason: "invalid_bid", errors: validation.errors };
    }

    return this.mutate(
      this.flow.placeBid, auctionId, validation.bid, `bid:${requestId}`,
      (ending): BidResult => ({ accepted: false, reason: "auction_ended", ending }),
    );
  }

  async closeAuction(auctionId: string, note: string, requestId: string = randomUUID()): Promise<CloseResult> {
    if (typeof note !== "string" || !note.trim()) {
      return { closed: false, reason: "invalid_note", error: "A closing note is required." };
    }

    return this.mutate(
      this.flow.closeAuction, auctionId, { note }, `close:${requestId}`,
      (ending): CloseResult => ({ closed: false, reason: "auction_ended", ending }),
    );
  }

  async getStatus(auctionId: string): Promise<AuctionStatus> {
    const lot = await this.readState(auctionId);
    const totalBids = lot.bidCount;
    if (lot.ending) return { status: "ended", totalBids, ending: lot.ending };
    return { status: "open", totalBids, expiresAt: lot.expiresAt };
  }

  async listBids(auctionId: string, before?: number): Promise<BidPage> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new TypeError("The page cursor must be a positive integer.");
    }

    for (;;) {
      const lot = await this.readState(auctionId);
      const newest = before === undefined ? lot.bidCount : Math.min(lot.bidCount, before - 1);
      const oldest = Math.max(retainedFloor(lot.bidCount), newest - PAGE_SIZE + 1);
      if (newest < oldest) return { bids: [], nextBefore: null };

      const keys = Array.from({ length: newest - oldest + 1 }, (_, index) =>
        bidSlots.instance(slotFor(newest - index)),
      );
      const [snapshot, ...slots] = await this.client.getAttributes(auctionId, auctionState, ...keys);
      if (!snapshot) throw new Error("Auction state is missing.");

      // The slots and floor come from one snapshot. A writer may have wrapped a slot
      // between the two reads, so always match the exact requested sequence.
      const floor = retainedFloor(snapshot.bidCount);
      if (before === undefined && floor > oldest) continue;

      const bids: Bid[] = [];
      for (const [index, bid] of slots.entries()) {
        const sequence = newest - index;
        if (sequence < floor) break;
        if (!bid || bid.sequence !== sequence) {
          throw new Error(`Missing retained bid ${sequence} on auction ${auctionId}.`);
        }
        bids.push(bid);
      }
      const last = bids.at(-1);
      return { bids, nextBefore: last && last.sequence > floor ? last.sequence : null };
    }
  }

  private async readState(auctionId: string) {
    const [lot] = await this.client.getAttributes(auctionId, auctionState);
    if (!lot) throw new Error(`Auction state is missing for ${auctionId}.`);
    return lot;
  }

  private async mutate<Input, Output>(
    method: (context: Context, input: Input) => RPCResult<Output>,
    auctionId: string,
    input: Input,
    requestId: string,
    endedResult: (ending: AuctionEnding) => Output,
  ): Promise<Output> {
    let backoffMs = 10;
    for (;;) {
      try {
        return await this.client.invokeRPCWithOptions(method, auctionId, input, { requestId });
      } catch (error) {
        if (error instanceof RpcLockConflictError) {
          // The handler did not run. Retry with the same identity and stagger callers.
          await delay(backoffMs + Math.random() * backoffMs);
          backoffMs = Math.min(250, backoffMs * 2);
          continue;
        }
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          const lot = await this.readState(auctionId);
          if (lot.ending) return endedResult(lot.ending);
        }
        throw error;
      }
    }
  }
}

function retainedFloor(bidCount: number): number {
  return Math.max(1, bidCount - RETAINED_BIDS + 1);
}

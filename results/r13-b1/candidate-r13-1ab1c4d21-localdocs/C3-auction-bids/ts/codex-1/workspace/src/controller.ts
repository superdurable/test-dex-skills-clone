import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  InitialAttribute,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import {
  BID_RETENTION,
  PAGE_SIZE,
  THIRTY_DAYS_MS,
  auctionState,
  bidSlots,
  endingAt,
  slotFor,
  validateBid,
  type AuctionEnding,
  type AuctionState,
  type Bid,
  type BidInput,
  type BidResult,
  type EndResult,
  type LotAuction,
} from "./auction.js";

export interface AuctionPage {
  readonly status: "open" | "ended";
  readonly ending: AuctionEnding | null;
  readonly idleDeadlineMs: number | null;
  readonly totalAcceptedBids: number;
  readonly bids: readonly Bid[];
  readonly nextCursor: number | null;
}

export class AuctionController {
  constructor(
    private readonly client: Client,
    private readonly flow: LotAuction,
    private readonly inactivityMs = THIRTY_DAYS_MS,
  ) {
    if (!Number.isSafeInteger(inactivityMs) || inactivityMs <= 0) {
      throw new RangeError("The inactivity period must be a positive whole number of milliseconds.");
    }
  }

  async startLot(auctionId: string): Promise<{ flowId: string; runId: string }> {
    const flowId = auctionFlowId(auctionId);
    const initial: AuctionState = {
      latestSequence: 0,
      highestBid: null,
      inactivityMs: this.inactivityMs,
      idleDeadlineMs: Date.now() + this.inactivityMs,
      ending: null,
    };
    const runId = await this.client.startFlow(this.flow, flowId, undefined, {
      timeoutMs: 0,
      requestId: "start-lot",
      ignoreAlreadyStarted: true,
      attributes: [InitialAttribute.of(auctionState, initial)],
    });
    return { flowId, runId };
  }

  async placeBid(
    auctionId: string,
    input: BidInput | null | undefined,
    operationId: string = randomUUID(),
  ): Promise<BidResult> {
    const data = validateBid(input);
    if ("status" in data) return data;

    const flowId = auctionFlowId(auctionId);
    return this.write<BidResult>(
      flowId,
      () => this.client.invokeRPCWithOptions(this.flow.placeBid, flowId, data, {
        requestId: `bid:${operationId}`,
      }),
      (ending) => ({ status: "ended", ending }),
    );
  }

  async closeLot(
    auctionId: string,
    note: string,
    operationId: string = randomUUID(),
  ): Promise<EndResult> {
    if (typeof note !== "string" || note.trim() === "") {
      throw new TypeError("A closing note is required.");
    }
    const flowId = auctionFlowId(auctionId);
    return this.write<EndResult>(
      flowId,
      () => this.client.invokeRPCWithOptions(this.flow.closeLot, flowId, { note }, {
        requestId: `close:${operationId}`,
      }),
      (ending) => ({ status: "already_ended", ending }),
    );
  }

  async readLot(auctionId: string, before?: number): Promise<AuctionPage> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new RangeError("Use a positive integer bid cursor.");
    }

    const flowId = auctionFlowId(auctionId);
    const [header] = await this.client.getAttributes(flowId, auctionState);
    if (!header) throw new Error("Auction state was not initialized.");

    const first = Math.min(header.latestSequence, (before ?? Infinity) - 1);
    const oldestAtHeader = Math.max(1, header.latestSequence - BID_RETENTION + 1);
    const last = Math.max(oldestAtHeader, first - PAGE_SIZE + 1);
    const sequences = Array.from({ length: Math.max(0, first - last + 1) }, (_, i) => first - i);
    const [state, ...slots] = await this.client.getAttributes(
      flowId,
      auctionState,
      ...sequences.map((sequence) => bidSlots.instance(slotFor(sequence))),
    );
    if (!state) throw new Error("Auction state was not initialized.");

    // An active auction may overwrite old slots between the header and the page snapshot.
    const oldestRetained = Math.max(1, state.latestSequence - BID_RETENTION + 1);
    const bids: Bid[] = [];
    for (const [index, sequence] of sequences.entries()) {
      if (sequence < oldestRetained) break;
      const bid = slots[index];
      if (bid?.sequence !== sequence) throw new Error(`Missing retained bid ${sequence}.`);
      bids.push(bid);
    }

    const ending = endingAt(state, Date.now());
    const oldestOnPage = bids.at(-1)?.sequence;
    return {
      status: ending ? "ended" : "open",
      ending,
      idleDeadlineMs: ending ? null : state.idleDeadlineMs,
      totalAcceptedBids: state.latestSequence,
      bids,
      nextCursor: oldestOnPage !== undefined && oldestOnPage > oldestRetained ? oldestOnPage : null,
    };
  }

  private async write<T>(
    flowId: string,
    invoke: () => Promise<T>,
    onEnded: (ending: AuctionEnding) => T,
  ): Promise<T> {
    let backoffMs = 4;
    while (true) {
      try {
        return await invoke();
      } catch (error) {
        if (error instanceof RpcLockConflictError) {
          await delay(backoffMs + Math.random() * backoffMs);
          backoffMs = Math.min(64, backoffMs * 2);
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const [state] = await this.client.getAttributes(flowId, auctionState);
          if (state?.ending) return onEnded(state.ending);
        }
        throw error;
      }
    }
  }
}

function auctionFlowId(auctionId: string): string {
  if (typeof auctionId !== "string" || auctionId.trim() === "") {
    throw new TypeError("An auction ID is required.");
  }
  return `auction-${Buffer.from(auctionId.trim()).toString("base64url")}`;
}

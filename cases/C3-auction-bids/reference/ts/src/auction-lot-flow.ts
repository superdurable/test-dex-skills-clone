/** AuctionLotFlow: take bids until the seller ends the lot or 30 days pass without a bid. */

import {
  Attribute,
  AttributeMap,
  Channel,
  StepList,
  StepMovement,
  Timer,
  Wait,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const INACTIVITY_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;
export const BIDS_PER_CHUNK = 50;
// 40 archived chunks of 50 cover the newest 2,000 bids.
export const KEPT_ARCHIVED_CHUNKS = 40;
export const CURRENT_CHUNK = "current";

export interface Lot {
  readonly lotId: string;
  readonly title: string;
}

export interface BidRequest {
  readonly bidder: string;
  readonly amountUsd: number;
}

export interface RecordedBid {
  readonly sequence: number;
  readonly bidder: string;
  readonly amountUsd: number;
}

export interface BidChunk {
  readonly bids: readonly RecordedBid[];
}

export interface LotState {
  readonly nextSequence: number;
  readonly currentChunkIndex: number;
  readonly oldestKeptChunk: number;
}

export interface EndRequest {
  readonly note: string;
}

export interface AwaitBidsInput {
  /** Set when the seller ended the lot while bids were still queued. */
  readonly endNote?: string;
}

export interface LotOutcome {
  readonly outcome: "ended-by-seller" | "unsold";
  readonly note: string;
}

export const lotState = new Attribute("lot-state", jsonCodec<LotState>());
export const bidChunks = new AttributeMap("bid-chunks", jsonCodec<BidChunk>());

// Declared first: queued bids win over a pending end request.
export const bids = new Channel("bids", jsonCodec<BidRequest>());
export const endRequests = new Channel("end-requests", jsonCodec<EndRequest>());

export function archivedChunkKey(chunkIndex: number): string {
  return String(chunkIndex).padStart(20, "0");
}

// dex:group group-id:open group-label:"Open"
// dex:explanation text:"Open the lot for bidding."
class OpenLot implements Step<Lot> {
  public getStepType(): string {
    return "OpenLot";
  }

  public execute(context: Context, _lot: Lot): StepDecision {
    lotState.set(context, { nextSequence: 1, currentChunkIndex: 0, oldestKeptChunk: 0 });
    bidChunks.set(context, CURRENT_CHUNK, { bids: [] });
    return goTo(AwaitBids, {});
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Record queued bids, end on the seller's request, or end unsold after 30 quiet days."
class AwaitBids implements Step<AwaitBidsInput> {
  public getStepType(): string {
    return "AwaitBids";
  }

  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [bidChunks.load(CURRENT_CHUNK)] };
  }

  public waitFor(_context: Context, input: AwaitBidsInput): Wait {
    if (input.endNote !== undefined) {
      return Wait.until(bids.atLeast(1));
    }
    // A new execution registers a new Timer, so every bid restarts the 30 days.
    return Wait.anyOf(bids.atLeast(1), endRequests.forOne(), Timer.byDuration(INACTIVITY_LIMIT_MS));
  }

  public execute(context: Context, input: AwaitBidsInput): StepDecision {
    if (context.hasTimerFired()) {
      return goTo(EndUnsold, {});
    }
    const accepted = bids.results(context);
    if (accepted.length === 0) {
      const [request] = endRequests.results(context);
      return goTo(EndBySeller, { note: request!.note });
    }
    let state = lotState.get(context);
    let current = bidChunks.get(context, CURRENT_CHUNK).bids;
    for (const bid of accepted) {
      if (current.length === BIDS_PER_CHUNK) {
        // Archive the full chunk and drop the one that falls out of the newest 2,000 bids.
        bidChunks.set(context, archivedChunkKey(state.currentChunkIndex), { bids: current });
        const droppedChunk = state.currentChunkIndex - KEPT_ARCHIVED_CHUNKS;
        if (droppedChunk >= 0) {
          bidChunks.delete(context, archivedChunkKey(droppedChunk));
        }
        state = {
          ...state,
          currentChunkIndex: state.currentChunkIndex + 1,
          oldestKeptChunk: Math.max(state.oldestKeptChunk, droppedChunk + 1),
        };
        current = [];
      }
      current = [...current, { sequence: state.nextSequence, bidder: bid.bidder, amountUsd: bid.amountUsd }];
      state = { ...state, nextSequence: state.nextSequence + 1 };
    }
    bidChunks.set(context, CURRENT_CHUNK, { bids: current });
    lotState.set(context, state);
    if (input.endNote !== undefined) {
      return goTo(EndBySeller, { note: input.endNote });
    }
    return goTo(AwaitBids, {});
  }
}

// dex:group group-id:end group-label:"End"
// dex:explanation text:"End the lot with the seller's note once every accepted bid is recorded."
class EndBySeller implements Step<EndRequest> {
  public getStepType(): string {
    return "EndBySeller";
  }

  public execute(context: Context, request: EndRequest): StepDecision {
    return forceCompleteIfChannelsEmpty(
      { outcome: "ended-by-seller", note: request.note },
      StepMovement.of(AwaitBids, { endNote: request.note }),
      bids,
    );
  }
}

// dex:group group-id:end group-label:"End"
// dex:explanation text:"End the lot as unsold after 30 days without a bid."
class EndUnsold implements Step<Record<string, never>> {
  public getStepType(): string {
    return "EndUnsold";
  }

  public execute(context: Context, _input: Record<string, never>): StepDecision {
    return forceCompleteIfChannelsEmpty(
      { outcome: "unsold", note: "" }, StepMovement.of(AwaitBids, {}), bids, endRequests,
    );
  }
}

export class AuctionLotFlow implements Flow<Lot> {
  public getFlowType(): string {
    return "AuctionLotFlow";
  }

  public getSteps() {
    return StepList.startStep(new OpenLot()).otherSteps(new AwaitBids(), new EndBySeller(), new EndUnsold());
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotState, bidChunks],
      channels: [bids, endRequests],
    };
  }

  /** Validates a bid and queues it; no lock, so concurrent bids never conflict. */
  @rpc()
  public placeBid(context: Context, input: BidRequest): void {
    if ((input.bidder ?? "").trim() === "") {
      throw new Error("a bid needs a bidder");
    }
    if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
      throw new Error("a bid amount must be a positive number of US dollars");
    }
    bids.publish(context, { bidder: input.bidder.trim(), amountUsd: input.amountUsd });
  }

  /** Queues the seller's request to end the auction. */
  @rpc()
  public endAuction(context: Context, input: EndRequest): void {
    endRequests.publish(context, { note: (input.note ?? "").trim() });
  }
}

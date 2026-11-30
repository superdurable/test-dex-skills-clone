import {
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  type Client,
} from "@superdurable/dex";
import {
  BIDS_PER_PAGE,
  RETAINED_BID_COUNT,
  bidKey,
  lastBidSequence,
  lotState,
  recentBids,
  validateBid,
  validateClosingNote,
  type AuctionLotFlow,
  type EndedHow,
  type PlaceBidResult,
  type RecordedBid,
} from "./lot-flow.js";

const flowIdOf = (lotId: string): string => `lot-${lotId}`;

export interface BidPage {
  /** Newest first. */
  readonly bids: readonly RecordedBid[];
  /** Pass as `before` to get the next older page. Absent when there are no older bids kept. */
  readonly nextBefore?: number;
}

export interface LotStatus {
  readonly status: "open" | "ended";
  readonly endedHow?: EndedHow;
  readonly closingNote?: string;
  /** Bids recorded so far. Bids just accepted may take a moment to show. */
  readonly bidsRecorded: number;
}

/** The application boundary: one method per user action. */
export class AuctionController {
  public constructor(
    private readonly client: Client,
    private readonly lotFlow: AuctionLotFlow,
  ) {}

  /** Opens a lot. Opening the same lot again is a no-op. */
  public async openLot(lotId: string): Promise<"opened" | "already-exists"> {
    if (lotId.trim() === "") {
      throw new TypeError("lotId is required");
    }
    try {
      await this.client.startFlow(this.lotFlow, flowIdOf(lotId), { lotId }, {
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

  /** Accepted means durably queued; it is never dropped. */
  public async placeBid(lotId: string, bidder: unknown, amountUsd: unknown): Promise<PlaceBidResult> {
    const checked = validateBid({ bidder, amountUsd });
    if ("reason" in checked) {
      return { accepted: false, reason: checked.reason };
    }
    try {
      return await this.client.invokeRPC(this.lotFlow.placeBid, flowIdOf(lotId), checked.bid);
    } catch (error: unknown) {
      return refusedBecauseLotIsNotOpen(error);
    }
  }

  /** The seller ends the auction. Bids accepted before this still count. */
  public async endAuction(lotId: string, closingNote: unknown): Promise<PlaceBidResult> {
    const checked = validateClosingNote(closingNote);
    if ("reason" in checked) {
      return { accepted: false, reason: checked.reason };
    }
    try {
      return await this.client.invokeRPC(this.lotFlow.endLotWithNote, flowIdOf(lotId), { note: checked.note });
    } catch (error: unknown) {
      return refusedBecauseLotIsNotOpen(error);
    }
  }

  /** Open or ended, and how it ended. Undefined when the lot does not exist. */
  public async getLotStatus(lotId: string): Promise<LotStatus | undefined> {
    try {
      const [state, last] = await this.client.getAttributes(flowIdOf(lotId), lotState, lastBidSequence);
      if (state === undefined) {
        return undefined;
      }
      const status: LotStatus = { status: state.status, bidsRecorded: last ?? 0 };
      return {
        ...status,
        ...(state.endedHow === undefined ? {} : { endedHow: state.endedHow }),
        ...(state.closingNote === undefined ? {} : { closingNote: state.closingNote }),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * One page of bids, newest first. Omit `before` for the newest page; pass the previous page's
   * `nextBefore` to go back. Only the most recent bids are kept. Undefined when the lot does not exist.
   */
  public async listBids(lotId: string, before?: number): Promise<BidPage | undefined> {
    const flowId = flowIdOf(lotId);
    try {
      const [last] = await this.client.getAttributes(flowId, lastBidSequence);
      if (last === undefined) {
        return undefined;
      }
      const oldestKept = Math.max(1, last - RETAINED_BID_COUNT + 1);
      const newest = Math.min(last, before === undefined ? last : before - 1);
      const oldest = Math.max(oldestKept, newest - BIDS_PER_PAGE + 1);
      if (newest < oldest) {
        return { bids: [] };
      }
      const reads = [];
      for (let sequence = newest; sequence >= oldest; sequence--) {
        reads.push(recentBids.instance(bidKey(sequence)));
      }
      const [first, ...rest] = reads;
      const values = await this.client.getAttributes(flowId, first!, ...rest);
      const bids = values.filter((bid): bid is RecordedBid => bid !== undefined);
      return oldest > oldestKept ? { bids, nextBefore: oldest } : { bids };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }
}

function refusedBecauseLotIsNotOpen(error: unknown): PlaceBidResult {
  // The lot is closed, or never existed. Anything else is a real failure and must surface.
  if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
    return { accepted: false, reason: "This auction has ended or does not exist." };
  }
  throw error;
}

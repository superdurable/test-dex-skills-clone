import { FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, } from "@superdurable/dex";
import { BIDS_PER_PAGE, RETAINED_BID_COUNT, bidKey, lastBidSequence, lotState, recentBids, validateBid, validateClosingNote, } from "./lot-flow.js";
const flowIdOf = (lotId) => `lot-${lotId}`;
/** The application boundary: one method per user action. */
export class AuctionController {
    client;
    lotFlow;
    constructor(client, lotFlow) {
        this.client = client;
        this.lotFlow = lotFlow;
    }
    /** Opens a lot. Opening the same lot again is a no-op. */
    async openLot(lotId) {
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
        }
        catch (error) {
            if (error instanceof FlowAlreadyStartedError) {
                return "already-exists";
            }
            throw error;
        }
    }
    /** Accepted means durably queued; it is never dropped. */
    async placeBid(lotId, bidder, amountUsd) {
        const checked = validateBid({ bidder, amountUsd });
        if ("reason" in checked) {
            return { accepted: false, reason: checked.reason };
        }
        try {
            return await this.client.invokeRPC(this.lotFlow.placeBid, flowIdOf(lotId), checked.bid);
        }
        catch (error) {
            return refusedBecauseLotIsNotOpen(error);
        }
    }
    /** The seller ends the auction. Bids accepted before this still count. */
    async endAuction(lotId, closingNote) {
        const checked = validateClosingNote(closingNote);
        if ("reason" in checked) {
            return { accepted: false, reason: checked.reason };
        }
        try {
            return await this.client.invokeRPC(this.lotFlow.endLotWithNote, flowIdOf(lotId), { note: checked.note });
        }
        catch (error) {
            return refusedBecauseLotIsNotOpen(error);
        }
    }
    /** Open or ended, and how it ended. Undefined when the lot does not exist. */
    async getLotStatus(lotId) {
        try {
            const [state, last] = await this.client.getAttributes(flowIdOf(lotId), lotState, lastBidSequence);
            if (state === undefined) {
                return undefined;
            }
            const status = { status: state.status, bidsRecorded: last ?? 0 };
            return {
                ...status,
                ...(state.endedHow === undefined ? {} : { endedHow: state.endedHow }),
                ...(state.closingNote === undefined ? {} : { closingNote: state.closingNote }),
            };
        }
        catch (error) {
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
    async listBids(lotId, before) {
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
            const values = await this.client.getAttributes(flowId, first, ...rest);
            const bids = values.filter((bid) => bid !== undefined);
            return oldest > oldestKept ? { bids, nextBefore: oldest } : { bids };
        }
        catch (error) {
            if (error instanceof FlowNotFoundError) {
                return undefined;
            }
            throw error;
        }
    }
}
function refusedBecauseLotIsNotOpen(error) {
    // The lot is closed, or never existed. Anything else is a real failure and must surface.
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "This auction has ended or does not exist." };
    }
    throw error;
}

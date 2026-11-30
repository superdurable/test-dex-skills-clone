var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
import { Attribute, AttributeMap, Channel, StepMovement, StepList, Timer, Wait, doubleCodec, forceCompleteIfChannelsEmpty, goTo, jsonCodec, rpc, } from "@superdurable/dex";
// ---------------------------------------------------------------- constants
/** Only this many most recent bids are kept. Older ones are deleted. */
export const RETAINED_BID_COUNT = 2_000;
/** Bids per page when reading, newest first. */
export const BIDS_PER_PAGE = 50;
/** The lot ends unsold after this long without a bid. Each bid restarts it. */
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1_000;
/** Most bids one Step execution takes from the queue. */
const BIDS_PER_BATCH = 100;
// --------------------------------------------------------------- validation
/** Returns the valid bid, or the reason the bid is refused. */
export function validateBid(request) {
    const bidder = request?.bidder;
    if (typeof bidder !== "string" || bidder.trim() === "") {
        return { reason: "A bid needs a bidder." };
    }
    const amount = request?.amountUsd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
        return { reason: "The bid amount must be a positive number of US dollars." };
    }
    return { bid: { bidder: bidder.trim(), amountUsd: amount } };
}
export function validateClosingNote(note) {
    if (typeof note !== "string" || note.trim() === "") {
        return { reason: "Ending the auction needs a closing note." };
    }
    return { note: note.trim() };
}
// ------------------------------------------------------------------- state
const bidRequestCodec = jsonCodec({
    typeName: "BidRequest",
    decode: (value) => (typeof value === "object" && value !== null ? value : {}),
});
const bidCodec = jsonCodec({
    typeName: "Bid",
    decode: (value) => {
        const candidate = value;
        if (typeof candidate?.bidder !== "string" || typeof candidate.amountUsd !== "number") {
            throw new TypeError("invalid Bid");
        }
        return { bidder: candidate.bidder, amountUsd: candidate.amountUsd };
    },
});
const recordedBidCodec = jsonCodec({
    typeName: "RecordedBid",
    decode: (value) => {
        const candidate = value;
        if (typeof candidate?.bidder !== "string" ||
            typeof candidate.amountUsd !== "number" ||
            typeof candidate.sequence !== "number") {
            throw new TypeError("invalid RecordedBid");
        }
        return { sequence: candidate.sequence, bidder: candidate.bidder, amountUsd: candidate.amountUsd };
    },
});
const closeRequestCodec = jsonCodec({
    typeName: "CloseRequest",
    decode: (value) => {
        const candidate = value;
        if (typeof candidate?.note !== "string") {
            throw new TypeError("invalid CloseRequest");
        }
        return { note: candidate.note };
    },
});
const lotInputCodec = jsonCodec({
    typeName: "LotInput",
    decode: (value) => {
        const candidate = value;
        if (typeof candidate?.lotId !== "string") {
            throw new TypeError("invalid LotInput");
        }
        return { lotId: candidate.lotId };
    },
});
const endLotInputCodec = jsonCodec({
    typeName: "EndLotInput",
    decode: (value) => {
        const candidate = value;
        if (candidate?.how !== "closed-by-seller" && candidate?.how !== "unsold") {
            throw new TypeError("invalid EndLotInput");
        }
        return candidate.closingNote === undefined || candidate.closingNote === null
            ? { how: candidate.how }
            : { how: candidate.how, closingNote: candidate.closingNote };
    },
});
const lotStateCodec = jsonCodec({
    typeName: "LotState",
    decode: (value) => value,
});
/** Accepted bids waiting to be recorded, in the order they were accepted. */
export const pendingBids = new Channel("pending-bids", bidCodec);
/** Seller requests to end the auction. */
export const closeRequests = new Channel("close-requests", closeRequestCodec);
/** Whether the lot is open or ended, and how it ended. */
export const lotState = new Attribute("lot-state", lotStateCodec);
/** How many bids have ever been recorded. Also the sequence number of the newest bid. */
export const lastBidSequence = new Attribute("last-bid-sequence", doubleCodec);
/** The most recent bids, one instance per bid, keyed by zero-padded sequence number. */
export const recentBids = new AttributeMap("recent-bids", recordedBidCodec);
export function bidKey(sequence) {
    return String(sequence).padStart(12, "0");
}
/**
 * Records bids in order, then deletes the bid that fell out of the retained window.
 * Each bid is its own AttributeMap instance, so recording never reads or rewrites older bids.
 */
function recordBids(context, bids) {
    if (bids.length === 0) {
        return;
    }
    let sequence = lastBidSequence.get(context);
    for (const bid of bids) {
        sequence += 1;
        recentBids.set(context, bidKey(sequence), { sequence, bidder: bid.bidder, amountUsd: bid.amountUsd });
        const expired = sequence - RETAINED_BID_COUNT;
        if (expired >= 1) {
            recentBids.delete(context, bidKey(expired));
        }
    }
    lastBidSequence.set(context, sequence);
}
// -------------------------------------------------------------------- steps
// dex:group group-id:open group-label:"Open the lot"
// dex:explanation text:"Marks the lot open and starts waiting for bids."
class OpenLot {
    inputCodec = lotInputCodec;
    getStepType() {
        return "OpenLot";
    }
    execute(context, _input) {
        lotState.set(context, { status: "open" });
        lastBidSequence.set(context, 0);
        return goTo(AwaitBids, {});
    }
}
// dex:group group-id:bidding group-label:"Collect bids"
// dex:explanation text:"Waits for bids, a closing request, or 30 days without a bid; each pass restarts the 30 days."
class AwaitBids {
    inputCodec = jsonCodec();
    getStepType() {
        return "AwaitBids";
    }
    waitFor(_context, _input) {
        // The seller's request is listed first so a flood of bids cannot starve it.
        // Bids accepted before it are still drained by EndLot, in order.
        return Wait.anyOf(closeRequests.forOne(), pendingBids.range(1, BIDS_PER_BATCH), Timer.byDuration(INACTIVITY_MS, "no-bids-for-30-days"));
    }
    execute(context, _input) {
        const [closeRequest] = closeRequests.results(context);
        if (closeRequest !== undefined) {
            return goTo(EndLot, { how: "closed-by-seller", closingNote: closeRequest.note });
        }
        const bids = pendingBids.results(context);
        if (bids.length > 0) {
            recordBids(context, bids);
            return goTo(AwaitBids, {}); // a new execution starts a fresh 30-day Timer
        }
        return goTo(EndLot, { how: "unsold" });
    }
}
// dex:group group-id:ending group-label:"End the lot"
// dex:explanation text:"Records every bid accepted so far, then ends the lot as closed by the seller or unsold."
class EndLot {
    inputCodec = endLotInputCodec;
    getStepType() {
        return "EndLot";
    }
    waitFor(_context, _input) {
        return Wait.until(pendingBids.atMost(BIDS_PER_BATCH)); // takes what is queued; never blocks
    }
    execute(context, input) {
        const bids = pendingBids.results(context);
        recordBids(context, bids);
        if (input.how === "unsold" && bids.length > 0) {
            // A bid slipped in as the 30 days ran out. The lot is not unsold.
            return goTo(AwaitBids, {});
        }
        if (bids.length >= BIDS_PER_BATCH) {
            // The queue may hold more. Keep draining before the lot shows as ended.
            return goTo(EndLot, input);
        }
        const state = input.closingNote === undefined
            ? { status: "ended", endedHow: input.how }
            : { status: "ended", endedHow: input.how, closingNote: input.closingNote };
        lotState.set(context, state);
        // Complete only if no bid arrived meanwhile; otherwise take those bids first.
        return forceCompleteIfChannelsEmpty({ ...state, totalBidsAccepted: lastBidSequence.get(context) }, StepMovement.of(EndLot, input), pendingBids);
    }
}
// --------------------------------------------------------------------- flow
/** One auction lot: bids come in at any time until the seller ends it or 30 days pass without a bid. */
let AuctionLotFlow = (() => {
    let _instanceExtraInitializers = [];
    let _placeBid_decorators;
    let _endLotWithNote_decorators;
    return class AuctionLotFlow {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(null) : void 0;
            _placeBid_decorators = [rpc({ inputCodec: bidRequestCodec })];
            _endLotWithNote_decorators = [rpc({ inputCodec: jsonCodec() })];
            __esDecorate(this, null, _placeBid_decorators, { kind: "method", name: "placeBid", static: false, private: false, access: { has: obj => "placeBid" in obj, get: obj => obj.placeBid }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _endLotWithNote_decorators, { kind: "method", name: "endLotWithNote", static: false, private: false, access: { has: obj => "endLotWithNote" in obj, get: obj => obj.endLotWithNote }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        openLot = (__runInitializers(this, _instanceExtraInitializers), new OpenLot());
        awaitBids = new AwaitBids();
        endLot = new EndLot();
        getFlowType() {
            return "AuctionLotFlow";
        }
        getSteps() {
            return StepList.startStep(this.openLot).otherSteps(this.awaitBids, this.endLot);
        }
        getPersistenceSchema() {
            return {
                attributes: [lotState, lastBidSequence, recentBids],
                channels: [pendingBids, closeRequests],
            };
        }
        /**
         * Accepts a valid bid by queueing it durably. No lock is taken, so simultaneous bids never conflict.
         * An invalid bid is refused with the reason and nothing is queued.
         */
        placeBid(context, request) {
            const checked = validateBid(request);
            if ("reason" in checked) {
                return { output: { accepted: false, reason: checked.reason } };
            }
            pendingBids.publish(context, checked.bid);
            return { output: { accepted: true } };
        }
        /** Asks the lot to end with the seller's closing note. Bids accepted before it still count. */
        endLotWithNote(context, request) {
            const checked = validateClosingNote(request?.note);
            if ("reason" in checked) {
                return { output: { accepted: false, reason: checked.reason } };
            }
            closeRequests.publish(context, { note: checked.note });
            return { output: { accepted: true } };
        }
    };
})();
export { AuctionLotFlow };

import {
  Attribute,
  AttributeMap,
  Channel,
  StepMovement,
  StepList,
  Timer,
  Wait,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

// ---------------------------------------------------------------- constants

/** Only this many most recent bids are kept. Older ones are deleted. */
export const RETAINED_BID_COUNT = 2_000;
/** Bids per page when reading, newest first. */
export const BIDS_PER_PAGE = 50;
/** The lot ends unsold after this long without a bid. Each bid restarts it. */
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1_000;
/** Most bids one Step execution takes from the queue. */
const BIDS_PER_BATCH = 100;

// -------------------------------------------------------------------- types

export interface LotInput {
  readonly lotId: string;
}

/** A bid as sent by a bidder. Untrusted until validated. */
export interface BidRequest {
  readonly bidder?: unknown;
  readonly amountUsd?: unknown;
}

/** A validated, accepted bid. */
export interface Bid {
  readonly bidder: string;
  readonly amountUsd: number;
}

/** An accepted bid after it has been recorded, with its place in acceptance order (1 = first). */
export interface RecordedBid extends Bid {
  readonly sequence: number;
}

export type PlaceBidResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string };

export type EndLotResult = PlaceBidResult;

export type EndedHow = "closed-by-seller" | "unsold";

export interface LotState {
  readonly status: "open" | "ended";
  readonly endedHow?: EndedHow;
  readonly closingNote?: string;
}

interface CloseRequest {
  readonly note: string;
}

interface EndLotInput {
  readonly how: EndedHow;
  readonly closingNote?: string;
}

// --------------------------------------------------------------- validation

/** Returns the valid bid, or the reason the bid is refused. */
export function validateBid(request: BidRequest | null | undefined): { bid: Bid } | { reason: string } {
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

export function validateClosingNote(note: unknown): { note: string } | { reason: string } {
  if (typeof note !== "string" || note.trim() === "") {
    return { reason: "Ending the auction needs a closing note." };
  }
  return { note: note.trim() };
}

// ------------------------------------------------------------------- state

const bidRequestCodec = jsonCodec<BidRequest>({
  typeName: "BidRequest",
  decode: (value) => (typeof value === "object" && value !== null ? (value as BidRequest) : {}),
});

const bidCodec = jsonCodec<Bid>({
  typeName: "Bid",
  decode: (value) => {
    const candidate = value as Partial<Bid>;
    if (typeof candidate?.bidder !== "string" || typeof candidate.amountUsd !== "number") {
      throw new TypeError("invalid Bid");
    }
    return { bidder: candidate.bidder, amountUsd: candidate.amountUsd };
  },
});

const recordedBidCodec = jsonCodec<RecordedBid>({
  typeName: "RecordedBid",
  decode: (value) => {
    const candidate = value as Partial<RecordedBid>;
    if (
      typeof candidate?.bidder !== "string" ||
      typeof candidate.amountUsd !== "number" ||
      typeof candidate.sequence !== "number"
    ) {
      throw new TypeError("invalid RecordedBid");
    }
    return { sequence: candidate.sequence, bidder: candidate.bidder, amountUsd: candidate.amountUsd };
  },
});

const closeRequestCodec = jsonCodec<CloseRequest>({
  typeName: "CloseRequest",
  decode: (value) => {
    const candidate = value as Partial<CloseRequest>;
    if (typeof candidate?.note !== "string") {
      throw new TypeError("invalid CloseRequest");
    }
    return { note: candidate.note };
  },
});

const lotInputCodec = jsonCodec<LotInput>({
  typeName: "LotInput",
  decode: (value) => {
    const candidate = value as Partial<LotInput>;
    if (typeof candidate?.lotId !== "string") {
      throw new TypeError("invalid LotInput");
    }
    return { lotId: candidate.lotId };
  },
});

const endLotInputCodec = jsonCodec<EndLotInput>({
  typeName: "EndLotInput",
  decode: (value) => {
    const candidate = value as Partial<EndLotInput>;
    if (candidate?.how !== "closed-by-seller" && candidate?.how !== "unsold") {
      throw new TypeError("invalid EndLotInput");
    }
    return candidate.closingNote === undefined || candidate.closingNote === null
      ? { how: candidate.how }
      : { how: candidate.how, closingNote: candidate.closingNote };
  },
});

const lotStateCodec = jsonCodec<LotState>({
  typeName: "LotState",
  decode: (value) => value as LotState,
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

export function bidKey(sequence: number): string {
  return String(sequence).padStart(12, "0");
}

/**
 * Records bids in order, then deletes the bid that fell out of the retained window.
 * Each bid is its own AttributeMap instance, so recording never reads or rewrites older bids.
 */
function recordBids(context: Context, bids: readonly Bid[]): void {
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
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;

  public getStepType(): string {
    return "OpenLot";
  }

  public execute(context: Context, _input: LotInput): StepDecision {
    lotState.set(context, { status: "open" });
    lastBidSequence.set(context, 0);
    return goTo(AwaitBids, {});
  }
}

// dex:group group-id:bidding group-label:"Collect bids"
// dex:explanation text:"Waits for bids, a closing request, or 30 days without a bid; each pass restarts the 30 days."
class AwaitBids implements Step<Record<string, never>> {
  public readonly inputCodec = jsonCodec<Record<string, never>>();

  public getStepType(): string {
    return "AwaitBids";
  }

  public waitFor(_context: Context, _input: Record<string, never>): Wait {
    // The seller's request is listed first so a flood of bids cannot starve it.
    // Bids accepted before it are still drained by EndLot, in order.
    return Wait.anyOf(
      closeRequests.forOne(),
      pendingBids.range(1, BIDS_PER_BATCH),
      Timer.byDuration(INACTIVITY_MS, "no-bids-for-30-days"),
    );
  }

  public execute(context: Context, _input: Record<string, never>): StepDecision {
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
class EndLot implements Step<EndLotInput> {
  public readonly inputCodec = endLotInputCodec;

  public getStepType(): string {
    return "EndLot";
  }

  public waitFor(_context: Context, _input: EndLotInput): Wait {
    return Wait.until(pendingBids.atMost(BIDS_PER_BATCH)); // takes what is queued; never blocks
  }

  public execute(context: Context, input: EndLotInput): StepDecision {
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
    const state: LotState =
      input.closingNote === undefined
        ? { status: "ended", endedHow: input.how }
        : { status: "ended", endedHow: input.how, closingNote: input.closingNote };
    lotState.set(context, state);
    // Complete only if no bid arrived meanwhile; otherwise take those bids first.
    return forceCompleteIfChannelsEmpty(
      { ...state, totalBidsAccepted: lastBidSequence.get(context) },
      StepMovement.of(EndLot, input),
      pendingBids,
    );
  }
}

// --------------------------------------------------------------------- flow

/** One auction lot: bids come in at any time until the seller ends it or 30 days pass without a bid. */
export class AuctionLotFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly awaitBids = new AwaitBids();
  private readonly endLot = new EndLot();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }

  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.awaitBids, this.endLot);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotState, lastBidSequence, recentBids],
      channels: [pendingBids, closeRequests],
    };
  }

  /**
   * Accepts a valid bid by queueing it durably. No lock is taken, so simultaneous bids never conflict.
   * An invalid bid is refused with the reason and nothing is queued.
   */
  @rpc({ inputCodec: bidRequestCodec })
  public placeBid(context: Context, request: BidRequest): RPCResult<PlaceBidResult> {
    const checked = validateBid(request);
    if ("reason" in checked) {
      return { output: { accepted: false, reason: checked.reason } };
    }
    pendingBids.publish(context, checked.bid);
    return { output: { accepted: true } };
  }

  /** Asks the lot to end with the seller's closing note. Bids accepted before it still count. */
  @rpc({ inputCodec: jsonCodec<{ note?: unknown }>() })
  public endLotWithNote(context: Context, request: { note?: unknown }): RPCResult<EndLotResult> {
    const checked = validateClosingNote(request?.note);
    if ("reason" in checked) {
      return { output: { accepted: false, reason: checked.reason } };
    }
    closeRequests.publish(context, { note: checked.note });
    return { output: { accepted: true } };
  }
}

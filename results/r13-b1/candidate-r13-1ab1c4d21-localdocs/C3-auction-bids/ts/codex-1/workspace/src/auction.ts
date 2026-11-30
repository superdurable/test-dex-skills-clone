import {
  Attribute,
  AttributeMap,
  Channel,
  Timer,
  Wait,
  StepList,
  declareRPCMethod,
  forceComplete,
  goTo,
  jsonCodec,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1_000;
export const BID_RETENTION = 2_000;
export const PAGE_SIZE = 50;

export interface Bid {
  readonly sequence: number;
  readonly bidder: string;
  readonly amountUsd: number;
  readonly acceptedAtMs: number;
}

export type AuctionEnding =
  | { readonly kind: "inactivity"; readonly endedAtMs: number; readonly winner: null }
  | {
    readonly kind: "seller";
    readonly endedAtMs: number;
    readonly note: string;
    readonly winner: Bid | null;
  };

export interface AuctionState {
  readonly latestSequence: number;
  readonly highestBid: Bid | null;
  readonly inactivityMs: number;
  readonly idleDeadlineMs: number;
  readonly ending: AuctionEnding | null;
}

export type BidInput = {
  readonly bidder?: unknown;
  readonly amountUsd?: unknown;
};

export type InvalidBid = {
  readonly status: "invalid";
  readonly reason: "bidder_required" | "amount_must_be_positive";
  readonly message: string;
};

export type BidResult =
  | { readonly status: "accepted"; readonly bid: Bid }
  | InvalidBid
  | { readonly status: "ended"; readonly ending: AuctionEnding };

export type EndResult = {
  readonly status: "closed" | "already_ended";
  readonly ending: AuctionEnding;
};

export const auctionState = new Attribute("auction-state", jsonCodec<AuctionState>());
export const bidSlots = new AttributeMap("bid-slots", jsonCodec<Bid>());
const sellerClosed = new Channel("seller-closed", voidCodec);

export function slotFor(sequence: number): string {
  return String((sequence - 1) % BID_RETENTION);
}

export function validateBid(input: BidInput | null | undefined):
  | { readonly bidder: string; readonly amountUsd: number }
  | InvalidBid {
  if (typeof input?.bidder !== "string" || input.bidder.trim() === "") {
    return { status: "invalid", reason: "bidder_required", message: "A bidder is required." };
  }
  const amount = input.amountUsd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return {
      status: "invalid",
      reason: "amount_must_be_positive",
      message: "The bid amount must be a positive, finite number in US dollars.",
    };
  }
  return { bidder: input.bidder.trim(), amountUsd: amount };
}

export function endingAt(state: AuctionState, now: number): AuctionEnding | null {
  if (state.ending) return state.ending;
  if (now < state.idleDeadlineMs) return null;
  return { kind: "inactivity", endedAtMs: state.idleDeadlineMs, winner: null };
}

function readState(context: Context): AuctionState {
  const state = auctionState.get(context);
  if (!state) throw new Error("Auction state was not initialized.");
  return state;
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for the seller to close the lot or for bidding to go idle."
class AwaitAuctionEnd implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "AwaitAuctionEnd";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [auctionState.lock()] };
  }

  public waitFor(context: Context): Wait {
    const state = readState(context);
    const delayMs = Math.max(0, state.idleDeadlineMs - Date.now());
    return Wait.anyOf(
      sellerClosed.forOne(),
      Timer.byDuration(Math.ceil(delayMs / 1_000) * 1_000, "auction-inactivity"),
    );
  }

  public execute(context: Context, _input: void): StepDecision {
    const state = readState(context);
    const ending = endingAt(state, Date.now());
    if (ending === null) {
      return goTo(AwaitAuctionEnd, undefined);
    }
    if (state.ending === null) {
      auctionState.set(context, { ...state, ending });
    }
    return forceComplete(ending);
  }
}

export class LotAuction implements Flow<void> {
  private readonly awaitAuctionEnd = new AwaitAuctionEnd();

  public getFlowType(): string {
    return "LotAuction";
  }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.awaitAuctionEnd);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [auctionState, bidSlots], channels: [sellerClosed] };
  }

  public placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    const data = validateBid(input);
    if ("status" in data) return { output: data };

    const state = readState(context);
    const now = Date.now();
    const ending = endingAt(state, now);
    if (ending) return { output: { status: "ended", ending } };

    const bid: Bid = { ...data, sequence: state.latestSequence + 1, acceptedAtMs: now };
    const highestBid = state.highestBid === null || bid.amountUsd > state.highestBid.amountUsd
      ? bid
      : state.highestBid;
    bidSlots.set(context, slotFor(bid.sequence), bid);
    auctionState.set(context, {
      ...state,
      latestSequence: bid.sequence,
      highestBid,
      idleDeadlineMs: now + state.inactivityMs,
    });
    return { output: { status: "accepted", bid } };
  }

  public closeLot(context: Context, input: { readonly note: string }): RPCResult<EndResult> {
    if (typeof input?.note !== "string" || input.note.trim() === "") {
      throw new TypeError("A closing note is required.");
    }
    const state = readState(context);
    const now = Date.now();
    const previousEnding = endingAt(state, now);
    if (previousEnding) {
      return { output: { status: "already_ended", ending: previousEnding } };
    }
    const ending: AuctionEnding = {
      kind: "seller",
      note: input.note,
      endedAtMs: now,
      winner: state.highestBid,
    };
    auctionState.set(context, { ...state, ending });
    sellerClosed.publish(context, undefined);
    return { output: { status: "closed", ending } };
  }
}

declareRPCMethod(LotAuction, "placeBid", { lockAttributes: [auctionState.lock()] });
declareRPCMethod(LotAuction, "closeLot", { lockAttributes: [auctionState.lock()] });

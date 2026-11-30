import {
  Attribute, AttributeMap, Channel, StepList, Timer, Wait, forceComplete, goTo,
  jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

export const RETAINED_BIDS = 2_000;
export const PAGE_SIZE = 50;
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1_000;

export interface BidInput {
  readonly bidder?: unknown;
  readonly amountUsd?: unknown;
}

interface ValidBid {
  readonly bidder: string;
  readonly amountUsd: number;
}

export interface Bid extends ValidBid {
  readonly sequence: number;
  readonly acceptedAt: number;
}

export type AuctionEnding =
  | {
      readonly reason: "seller";
      readonly endedAt: number;
      readonly note: string;
      readonly winner: Bid | null;
    }
  | {
      readonly reason: "inactivity";
      readonly endedAt: number;
      readonly winner: null;
    };

interface AuctionState {
  readonly bidCount: number;
  readonly bestBid: Bid | null;
  readonly expiresAt: number;
  readonly ending: AuctionEnding | null;
}

export type BidResult =
  | { readonly accepted: true; readonly bid: Bid }
  | { readonly accepted: false; readonly reason: "invalid_bid"; readonly errors: readonly string[] }
  | { readonly accepted: false; readonly reason: "auction_ended"; readonly ending: AuctionEnding };

export type CloseResult =
  | { readonly closed: true; readonly ending: AuctionEnding }
  | { readonly closed: false; readonly reason: "invalid_note"; readonly error: string }
  | { readonly closed: false; readonly reason: "auction_ended"; readonly ending: AuctionEnding };

export const auctionState = new Attribute("auction-state", jsonCodec<AuctionState>());
export const bidSlots = new AttributeMap("bid-slots", jsonCodec<Bid>());
const auctionEnded = new Channel("auction-ended", jsonCodec<{ ended: true }>());

export function slotFor(sequence: number): string {
  return String((sequence - 1) % RETAINED_BIDS);
}

export function validateBid(input: BidInput | null | undefined):
  { readonly bid: ValidBid } | { readonly errors: readonly string[] } {
  const bidder = typeof input?.bidder === "string" ? input.bidder : "";
  const amount = input?.amountUsd;
  const errors: string[] = [];
  if (!bidder.trim()) errors.push("A bidder is required.");
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    errors.push("The bid amount must be a finite number greater than zero in USD.");
    return { errors };
  }
  return errors.length ? { errors } : { bid: { bidder, amountUsd: amount } };
}

function loadAuction(context: Context): AuctionState {
  const state = auctionState.get(context);
  if (!state) throw new Error("Auction state is missing.");
  return state;
}

function inactivityEnding(expiresAt: number): AuctionEnding {
  return { reason: "inactivity", endedAt: expiresAt, winner: null };
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for seller close or for the current inactivity deadline to pass."
class WatchAuction implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "WatchAuction";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [auctionState.lock()] };
  }

  waitFor(context: Context): Wait {
    const lot = loadAuction(context);
    if (lot.ending) return Wait.skipImmediately();

    // Dex Timers use whole seconds. Round up and recheck the deadline under the lock.
    const remainingMs = Math.max(0, lot.expiresAt - Date.now());
    const durationMs = Math.ceil(remainingMs / 1_000) * 1_000;
    return Wait.anyOf(auctionEnded.forOne(), Timer.byDuration(durationMs, "inactivity"));
  }

  execute(context: Context, _input: void): StepDecision {
    const lot = loadAuction(context);
    if (lot.ending) return forceComplete(lot.ending);
    if (Date.now() < lot.expiresAt) return goTo(WatchAuction, undefined);

    const ending = inactivityEnding(lot.expiresAt);
    auctionState.set(context, { ...lot, ending });
    return forceComplete(ending);
  }
}

export class AuctionFlow implements Flow<void> {
  private readonly watchAuction = new WatchAuction();

  constructor(private readonly inactivityMs = INACTIVITY_MS) {}

  getFlowType(): string {
    return "AuctionFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.watchAuction);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [auctionState, bidSlots], channels: [auctionEnded] };
  }

  initialState(): AuctionState {
    return {
      bidCount: 0,
      bestBid: null,
      expiresAt: Date.now() + this.inactivityMs,
      ending: null,
    };
  }

  @rpc({ lockAttributes: [auctionState.lock()] })
  placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    const validation = validateBid(input);
    if ("errors" in validation) {
      return { output: { accepted: false, reason: "invalid_bid", errors: validation.errors } };
    }

    const lot = loadAuction(context);
    const now = Date.now();
    const ending = this.endingIfDue(context, lot, now);
    if (ending) return { output: { accepted: false, reason: "auction_ended", ending } };

    const bid: Bid = { ...validation.bid, sequence: lot.bidCount + 1, acceptedAt: now };
    const bestBid = !lot.bestBid || bid.amountUsd > lot.bestBid.amountUsd ? bid : lot.bestBid;

    // The shared state lock owns the sequence and every slot write.
    bidSlots.set(context, slotFor(bid.sequence), bid);
    auctionState.set(context, {
      bidCount: bid.sequence,
      bestBid,
      expiresAt: Math.max(lot.expiresAt, now + this.inactivityMs),
      ending: null,
    });
    return { output: { accepted: true, bid } };
  }

  @rpc({ lockAttributes: [auctionState.lock()] })
  closeAuction(context: Context, input: { readonly note: string }): RPCResult<CloseResult> {
    const note = typeof input?.note === "string" ? input.note : "";
    if (!note.trim()) {
      return { output: { closed: false, reason: "invalid_note", error: "A closing note is required." } };
    }

    const lot = loadAuction(context);
    const now = Date.now();
    const existing = this.endingIfDue(context, lot, now);
    if (existing) return { output: { closed: false, reason: "auction_ended", ending: existing } };

    const ending: AuctionEnding = { reason: "seller", endedAt: now, note, winner: lot.bestBid };
    this.recordEnding(context, lot, ending);
    return { output: { closed: true, ending } };
  }

  private endingIfDue(context: Context, lot: AuctionState, now: number): AuctionEnding | null {
    if (lot.ending || now < lot.expiresAt) return lot.ending;

    const ending = inactivityEnding(lot.expiresAt);
    this.recordEnding(context, lot, ending);
    return ending;
  }

  private recordEnding(context: Context, lot: AuctionState, ending: AuctionEnding): void {
    auctionState.set(context, { ...lot, ending });
    auctionEnded.publish(context, { ended: true });
  }
}

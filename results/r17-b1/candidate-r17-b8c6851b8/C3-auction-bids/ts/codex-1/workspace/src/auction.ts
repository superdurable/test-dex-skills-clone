import { Buffer } from "node:buffer";
import {
  Attribute, AttributeMap, Channel, StepList, StepMovement, Timer, Wait,
  booleanCodec, goTo, gracefulComplete, jsonCodec, rpc, voidCodec,
} from "@superdurable/dex";
import type {
  Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1_000;
export const BID_RETENTION = 2_000;
export const PAGE_SIZE = 50;

export interface Bid {
  sequence: number;
  bidder: string;
  amountUsd: number;
  acceptedAt: number;
}

export type AuctionEnd =
  | { reason: "seller"; endedAt: number; note: string }
  | { reason: "inactivity"; endedAt: number; unsold: true };

export interface AuctionState {
  bidCount: number;
  inactivityMs: number;
  deadline: number;
  end?: AuctionEnd;
}

export type AuctionStatus =
  | { status: "open"; bidCount: number; deadline: number }
  | { status: "ended"; bidCount: number; end: AuctionEnd };

type InvalidBid = { accepted: false; reason: "invalid_bid"; message: string };
type Ended = { accepted: false; reason: "auction_ended"; end: AuctionEnd };

export type BidResult = { accepted: true; bid: Bid } | InvalidBid | Ended;
export type CloseResult = { accepted: true; end: AuctionEnd } | Ended;

export function validateBid(input: unknown): Omit<Bid, "sequence" | "acceptedAt"> | InvalidBid {
  const fields = input as { bidder?: unknown; amountUsd?: unknown } | null | undefined;
  const bidder = typeof fields?.bidder === "string" ? fields.bidder.trim() : "";
  if (!bidder) {
    return { accepted: false, reason: "invalid_bid", message: "A bidder is required." };
  }
  if (Buffer.byteLength(bidder, "utf8") > 4_096) {
    return { accepted: false, reason: "invalid_bid", message: "The bidder ID exceeds 4 KiB." };
  }
  const amountUsd = fields?.amountUsd;
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd <= 0) {
    return { accepted: false, reason: "invalid_bid", message: "The USD amount must be a finite positive number." };
  }
  return { bidder, amountUsd };
}

export function effectiveEnd(state: AuctionState, now: number): AuctionEnd | undefined {
  if (state.end) return state.end;
  if (now >= state.deadline) {
    return { reason: "inactivity", endedAt: state.deadline, unsold: true };
  }
  return undefined;
}

export function publicStatus(state: AuctionState, now: number): AuctionStatus {
  const end = effectiveEnd(state, now);
  return end
    ? { status: "ended", bidCount: state.bidCount, end }
    : { status: "open", bidCount: state.bidCount, deadline: state.deadline };
}

export const auctionState = new Attribute("auction-state", jsonCodec<AuctionState>()).writesRequireLock();
export const bids = new AttributeMap("bids", jsonCodec<Bid>()).writesRequireAttributeLock(auctionState);
const bidActivity = new Channel("bid-activity", booleanCodec).publishesRequireAttributeLock(auctionState);

function readState(context: Context): AuctionState {
  const state = auctionState.get(context);
  if (!state) throw new Error("The auction state is missing.");
  return state;
}

// dex:group group-id:lifecycle group-label:"Auction lifecycle"
// dex:explanation text:"Wait for bid activity or for 30 days of inactivity, then recheck the committed deadline."
class AwaitInactivity implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "AwaitInactivity";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [auctionState.lock()] };
  }

  waitFor(context: Context): Wait {
    const state = readState(context);
    const remainingMs = Math.max(0, state.deadline - Date.now());
    // The released SDK requires whole seconds on the Timer wire format.
    const timerMs = Math.ceil(remainingMs / 1_000) * 1_000;
    return Wait.anyOf(
      bidActivity.forOne("bid"),
      Timer.byDuration(timerMs, "inactivity"),
    );
  }

  execute(context: Context, _input: void): StepDecision {
    const state = readState(context);
    const end = effectiveEnd(state, Date.now());
    if (!end) return goTo(AwaitInactivity, undefined);

    auctionState.set(context, { ...state, end });
    return gracefulComplete(end);
  }
}

// dex:group group-id:lifecycle group-label:"Auction lifecycle"
// dex:explanation text:"Complete the Flow with the seller's committed closing outcome."
class FinishAuction implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "FinishAuction";
  }

  execute(context: Context): StepDecision {
    return gracefulComplete(readState(context).end);
  }
}

export class AuctionFlow implements Flow<void> {
  readonly inputCodec = voidCodec;
  private readonly awaitInactivity = new AwaitInactivity();
  private readonly finishAuction = new FinishAuction();

  getFlowType(): string {
    return "Auction";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.awaitInactivity).otherSteps(this.finishAuction);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [auctionState, bids], channels: [bidActivity] };
  }

  @rpc({ inputCodec: jsonCodec<unknown>(), lockAttributes: [auctionState.lock()] })
  placeBid(context: Context, input: unknown): RPCResult<BidResult> {
    const details = validateBid(input);
    if ("reason" in details) return { output: details };

    const state = readState(context);
    const now = Date.now();
    const end = effectiveEnd(state, now);
    if (end) return { output: { accepted: false, reason: "auction_ended", end } };

    const sequence = state.bidCount + 1;
    const bid = { ...details, sequence, acceptedAt: now };
    bids.set(context, String(sequence), bid);
    if (sequence > BID_RETENTION) {
      bids.delete(context, String(sequence - BID_RETENTION));
    }

    auctionState.set(context, { ...state, bidCount: sequence, deadline: now + state.inactivityMs });
    if (bidActivity.size(context) === 0) bidActivity.publish(context, true);
    return { output: { accepted: true, bid } };
  }

  @rpc({ inputCodec: jsonCodec<{ note: string }>(), lockAttributes: [auctionState.lock()] })
  closeAuction(context: Context, input: { note: string }): RPCResult<CloseResult> {
    if (typeof input?.note !== "string") throw new TypeError("The closing note must be a string.");
    const state = readState(context);
    const now = Date.now();
    const previousEnd = effectiveEnd(state, now);
    if (previousEnd) {
      return { output: { accepted: false, reason: "auction_ended", end: previousEnd } };
    }

    const end: AuctionEnd = { reason: "seller", endedAt: now, note: input.note };
    auctionState.set(context, { ...state, end });
    return {
      output: { accepted: true, end },
      cancelingSteps: [AwaitInactivity],
      nextSteps: [StepMovement.of(FinishAuction, undefined)],
    };
  }
}

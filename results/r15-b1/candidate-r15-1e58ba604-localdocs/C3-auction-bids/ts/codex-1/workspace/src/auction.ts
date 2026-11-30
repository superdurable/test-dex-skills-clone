import {
  Attribute, AttributeMap, Channel, StepList, Timer, Wait, goTo,
  gracefulComplete, jsonCodec, rpc, voidCodec,
} from "@superdurable/dex"
import type {
  Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex"

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1_000
export const RETAINED_BIDS = 2_000
export const PAGE_SIZE = 50

export interface BidInput {
  bidder?: unknown
  amountUsd?: unknown
}

export interface Bid {
  sequence: number
  bidder: string
  amountUsd: number
  acceptedAtMs: number
}

export type AuctionEnd =
  | { reason: "seller"; endedAtMs: number; note: string; winner: Bid | null }
  | { reason: "inactivity"; endedAtMs: number; winner: null }

export interface AuctionState {
  lastSequence: number
  idleDeadlineMs: number
  leader: Bid | null
  end: AuctionEnd | null
}

export type AuctionStatus =
  | { status: "open"; idleDeadlineMs: number; totalAccepted: number }
  | { status: "ended"; end: AuctionEnd; totalAccepted: number }

export type BidResult =
  | { accepted: true; bid: Bid }
  | { accepted: false; reason: "invalid"; message: string }
  | { accepted: false; reason: "ended"; end: AuctionEnd }

export type CloseResult = { closed: boolean; end: AuctionEnd }

export const auctionState = new Attribute("auction-state", jsonCodec<AuctionState>())
export const retainedBids = new AttributeMap("retained-bids", jsonCodec<Bid>())
const sellerClosed = new Channel("seller-closed", voidCodec)
const auctionLock = auctionState.lock()

export function bidSlot(sequence: number): string {
  return String((sequence - 1) % RETAINED_BIDS)
}

export function initialAuctionState(nowMs: number, inactivityMs = INACTIVITY_MS): AuctionState {
  return { lastSequence: 0, idleDeadlineMs: nowMs + inactivityMs, leader: null, end: null }
}

export function endAt(state: AuctionState, nowMs: number): AuctionEnd | null {
  if (state.end) return state.end
  if (nowMs < state.idleDeadlineMs) return null
  return { reason: "inactivity", endedAtMs: state.idleDeadlineMs, winner: null }
}

export function statusAt(state: AuctionState, nowMs: number): AuctionStatus {
  const end = endAt(state, nowMs)
  return end
    ? { status: "ended", end, totalAccepted: state.lastSequence }
    : { status: "open", idleDeadlineMs: state.idleDeadlineMs, totalAccepted: state.lastSequence }
}

export function validateBid(input: BidInput): Pick<Bid, "bidder" | "amountUsd"> | string {
  const bidder = input?.bidder
  const amountUsd = input?.amountUsd
  if (typeof bidder !== "string" || bidder.trim().length === 0) {
    return "A bidder is required."
  }
  // Bound the serialized record so a full bid ring fits in Dex's state budget.
  if (Buffer.byteLength(JSON.stringify(bidder), "utf8") > 8_192) {
    return "The bidder identifier is too long."
  }
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd <= 0) {
    return "The USD amount must be a finite positive number."
  }
  return { bidder, amountUsd }
}

function readState(context: Context): AuctionState {
  const state = auctionState.get(context)
  if (!state) throw new Error("The auction is missing its initial state.")
  return state
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for seller closure or inactivity, then check the latest committed auction deadline."
class AwaitAuctionEnd implements Step<void> {
  public readonly inputCodec = voidCodec

  public getStepType(): string {
    return "AwaitAuctionEnd"
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [auctionLock], executeDurability: "sync" }
  }

  public waitFor(context: Context): Wait {
    const state = readState(context)
    if (state.end) return Wait.skipImmediately()
    const remainingMs = Math.max(0, state.idleDeadlineMs - Date.now())
    // Dex encodes Timer delays in whole seconds. Admission still checks the exact cutoff.
    const delayMs = Math.ceil(remainingMs / 1_000) * 1_000
    return Wait.anyOf(sellerClosed.forOne(), Timer.byDuration(delayMs, "inactivity"))
  }

  public execute(context: Context, _input: void): StepDecision {
    const state = readState(context)
    const end = endAt(state, Date.now())
    if (end) {
      if (!state.end) auctionState.set(context, { ...state, end })
      return gracefulComplete(end)
    }
    // A bid may have extended the deadline since the Timer was armed.
    return goTo(AwaitAuctionEnd, undefined)
  }
}

export class AuctionFlow implements Flow<void> {
  private readonly awaitAuctionEnd = new AwaitAuctionEnd()

  public constructor(public readonly inactivityMs = INACTIVITY_MS) {}

  public getFlowType(): string {
    return "AuctionFlow"
  }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.awaitAuctionEnd)
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [auctionState, retainedBids], channels: [sellerClosed] }
  }

  @rpc({ lockAttributes: [auctionLock] })
  public placeBid(context: Context, input: BidInput): RPCResult<BidResult> {
    const valid = validateBid(input)
    if (typeof valid === "string") {
      return { output: { accepted: false, reason: "invalid", message: valid } }
    }

    const state = readState(context)
    const acceptedAtMs = Date.now()
    const end = endAt(state, acceptedAtMs)
    if (end) return { output: { accepted: false, reason: "ended", end } }

    const bid: Bid = { ...valid, sequence: state.lastSequence + 1, acceptedAtMs }
    const leader = !state.leader || bid.amountUsd > state.leader.amountUsd ? bid : state.leader
    retainedBids.set(context, bidSlot(bid.sequence), bid)
    auctionState.set(context, {
      ...state,
      lastSequence: bid.sequence,
      idleDeadlineMs: Math.max(state.idleDeadlineMs, acceptedAtMs + this.inactivityMs),
      leader,
    })
    return { output: { accepted: true, bid } }
  }

  @rpc({ lockAttributes: [auctionLock] })
  public closeAuction(context: Context, input: { note: string }): RPCResult<CloseResult> {
    if (typeof input?.note !== "string") throw new TypeError("A closing note is required.")
    const state = readState(context)
    const endedAtMs = Date.now()
    const existing = endAt(state, endedAtMs)
    if (existing) return { output: { closed: false, end: existing } }

    const end: AuctionEnd = { reason: "seller", endedAtMs, note: input.note, winner: state.leader }
    auctionState.set(context, { ...state, end })
    sellerClosed.publish(context, undefined)
    return { output: { closed: true, end } }
  }
}

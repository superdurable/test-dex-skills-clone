import {
  Attribute,
  AttributeMap,
  Channel,
  Timer,
  StepList,
  StepMovement,
  Wait,
  declareRPCMethod,
  forceCompleteIfChannelsEmpty,
  goTo,
  gracefulComplete,
  jsonCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

// ---- Business constants -------------------------------------------------
export const INACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60_000; // 30 days, restarted by every bid
export const INACTIVITY_TIMER_ID = "lot-inactivity";
export const PAGE_SIZE = 50;
export const RETAINED_BIDS = 2_000;
/** Archived chunks kept. Together with the open "current" chunk this retains at least 2,000 bids. */
export const RETAINED_ARCHIVED_CHUNKS = RETAINED_BIDS / PAGE_SIZE;
const MAX_BIDS_PER_BATCH = 200;
export const CURRENT_CHUNK = "current";

// ---- Types ---------------------------------------------------------------
export interface Bid {
  readonly sequence: number; // 0-based, assigned in acceptance order
  readonly bidder: string;
  readonly amountUsd: number;
}
interface AcceptedBid {
  readonly bidder: string;
  readonly amountUsd: number;
}
export interface BidReceipt {
  readonly accepted: boolean;
  readonly reason?: string;
}
export type LotStatus =
  | { readonly state: "open" }
  | { readonly state: "ended"; readonly closingNote: string }
  | { readonly state: "unsold" };
export interface LotCounters {
  readonly nextSequence: number; // total bids ever recorded
  readonly oldestRetainedSequence: number; // bids below this were dropped
}
export interface LotInput {
  readonly lotId: string;
}
interface Closure {
  readonly note: string;
}
interface Pending {
  /** Set when the seller ended the lot and recorded bids must drain first. */
  readonly closure?: Closure;
}

// ---- Codecs --------------------------------------------------------------
const lotInputCodec = jsonCodec<LotInput>({
  typeName: "LotInput",
  decode: (v) => {
    const c = v as Partial<LotInput>;
    if (typeof c.lotId !== "string" || c.lotId === "") throw new TypeError("invalid LotInput");
    return { lotId: c.lotId };
  },
});
const acceptedBidCodec = jsonCodec<AcceptedBid>({
  typeName: "AcceptedBid",
  decode: (v) => v as AcceptedBid,
});
const closureCodec = jsonCodec<Closure>({ typeName: "Closure", decode: (v) => v as Closure });
const pendingCodec = jsonCodec<Pending>({ typeName: "Pending", decode: (v) => v as Pending });
const bidChunkCodec = jsonCodec<Bid[]>({ typeName: "BidChunk", decode: (v) => v as Bid[] });
const lotStatusCodec = jsonCodec<LotStatus>({ typeName: "LotStatus", decode: (v) => v as LotStatus });
const countersCodec = jsonCodec<LotCounters>({ typeName: "LotCounters", decode: (v) => v as LotCounters });
// Lenient on purpose: bid validation happens in the RPC so the bidder gets a reason, not a codec error.
const bidRequestCodec = jsonCodec<unknown>({ typeName: "BidRequest", decode: (v) => v });
const bidReceiptCodec = jsonCodec<BidReceipt>({ typeName: "BidReceipt", decode: (v) => v as BidReceipt });
const closureReceiptCodec = jsonCodec<Closure>({ typeName: "ClosureRequest", decode: (v) => v as Closure });

// ---- Persistence ---------------------------------------------------------
export const lotStatus = new Attribute("lot-status", lotStatusCodec);
export const lotCounters = new Attribute("lot-counters", countersCodec);
/** Sequentially chunked bids: "current" is the only mutable chunk; archived chunks use zero-padded chunk numbers. */
export const bidChunks = new AttributeMap("bid-chunks", bidChunkCodec);
const incomingBids = new Channel("incoming-bids", acceptedBidCodec);
const sellerClosures = new Channel("seller-closures", closureCodec);

export function archivedChunkKey(chunkNumber: number): string {
  return String(chunkNumber).padStart(10, "0");
}

export function validateBid(raw: unknown): { ok: true; bid: AcceptedBid } | { ok: false; reason: string } {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "A bid needs a bidder and an amount." };
  const { bidder, amountUsd } = raw as { bidder?: unknown; amountUsd?: unknown };
  if (typeof bidder !== "string" || bidder.trim() === "") return { ok: false, reason: "The bid has no bidder." };
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd <= 0) {
    return { ok: false, reason: "The bid amount must be a positive number of US dollars." };
  }
  return { ok: true, bid: { bidder: bidder.trim(), amountUsd } };
}

// ---- Steps ---------------------------------------------------------------
// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Marks the lot open and starts waiting for bids."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;
  public getStepType(): string {
    return "OpenLot";
  }
  public execute(context: Context, _lot: LotInput): StepDecision {
    lotStatus.set(context, { state: "open" });
    lotCounters.set(context, { nextSequence: 0, oldestRetainedSequence: 0 });
    return goTo(AwaitBidOrClosure, {});
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Waits for bids, a seller closing note, or 30 days of silence, then records the bids in order."
class AwaitBidOrClosure implements Step<Pending> {
  public readonly inputCodec = pendingCodec;
  public getStepType(): string {
    return "AwaitBidOrClosure";
  }
  public getStepOptions(): StepOptions {
    return {
      executeLoadAttributeMapInstances: [bidChunks.load(CURRENT_CHUNK)],
    };
  }
  public waitFor(_context: Context, pending: Pending): Wait {
    if (pending.closure) {
      // Drain accepted bids before the lot is allowed to end.
      return Wait.until(incomingBids.range(1, MAX_BIDS_PER_BATCH));
    }
    // Bids are declared first so bids accepted before a closure are always recorded first.
    // A fresh Timer starts with every execution, so each batch of bids restarts the 30 days.
    return Wait.anyOf(
      incomingBids.range(1, MAX_BIDS_PER_BATCH),
      sellerClosures.forOne(),
      Timer.byDuration(INACTIVITY_WINDOW_MS, INACTIVITY_TIMER_ID),
    );
  }
  public execute(context: Context, pending: Pending): StepDecision {
    if (!pending.closure && context.hasTimerFired()) {
      return goTo(CloseLotUnsold, {});
    }
    const bids = incomingBids.results(context);
    if (bids.length === 0) {
      const [closure] = sellerClosures.results(context);
      return goTo(CloseLotEnded, { closure: closure ?? { note: "" } });
    }
    appendBids(context, bids);
    lotStatus.set(context, { state: "open" }); // undo any optimistic close from a drained retry
    if (pending.closure) return goTo(CloseLotEnded, pending);
    return goTo(AwaitBidOrClosure, {});
  }
}

function appendBids(context: Context, accepted: readonly AcceptedBid[]): void {
  const counters = lotCounters.get(context) ?? { nextSequence: 0, oldestRetainedSequence: 0 };
  let nextSequence = counters.nextSequence;
  let oldest = counters.oldestRetainedSequence;
  let current: Bid[] = [...(bidChunks.get(context, CURRENT_CHUNK) ?? [])];
  for (const bid of accepted) {
    current.push({ sequence: nextSequence, bidder: bid.bidder, amountUsd: bid.amountUsd });
    nextSequence += 1;
    if (current.length === PAGE_SIZE) {
      const chunkNumber = current[0].sequence / PAGE_SIZE;
      bidChunks.set(context, archivedChunkKey(chunkNumber), current);
      current = [];
      const expired = chunkNumber - RETAINED_ARCHIVED_CHUNKS;
      if (expired >= 0) {
        bidChunks.delete(context, archivedChunkKey(expired));
        oldest = (expired + 1) * PAGE_SIZE;
      }
    }
  }
  if (current.length === 0) bidChunks.delete(context, CURRENT_CHUNK);
  else bidChunks.set(context, CURRENT_CHUNK, current);
  lotCounters.set(context, { nextSequence, oldestRetainedSequence: oldest });
}

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Ends the lot at the seller's request once every accepted bid is recorded."
class CloseLotEnded implements Step<Pending> {
  public readonly inputCodec = pendingCodec;
  public getStepType(): string {
    return "CloseLotEnded";
  }
  public execute(context: Context, pending: Pending): StepDecision {
    const note = pending.closure?.note ?? "";
    lotStatus.set(context, { state: "ended", closingNote: note });
    // If a bid slipped in, the lot goes back to recording it and ends right after.
    return forceCompleteIfChannelsEmpty("ended", StepMovement.of(AwaitBidOrClosure, pending), incomingBids);
  }
}

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Ends the lot as unsold after 30 days without bids."
class CloseLotUnsold implements Step<Pending> {
  public readonly inputCodec = pendingCodec;
  public getStepType(): string {
    return "CloseLotUnsold";
  }
  public execute(context: Context, _pending: Pending): StepDecision {
    lotStatus.set(context, { state: "unsold" });
    // A bid or closure that arrived at the same moment wins: reopen and handle it.
    return forceCompleteIfChannelsEmpty("unsold", StepMovement.of(AwaitBidOrClosure, {}), incomingBids, sellerClosures);
  }
}

// ---- Flow ------------------------------------------------------------------
export class AuctionLotFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly awaitBidOrClosure = new AwaitBidOrClosure();
  private readonly closeLotEnded = new CloseLotEnded();
  private readonly closeLotUnsold = new CloseLotUnsold();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(
      this.awaitBidOrClosure,
      this.closeLotEnded,
      this.closeLotUnsold,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotStatus, lotCounters, bidChunks],
          channels: [incomingBids, sellerClosures],
    };
  }

  /** Validates and queues a bid. No locks: concurrent bidders never conflict. */
  public placeBid(context: Context, request: unknown): RPCResult<BidReceipt> {
    const checked = validateBid(request);
    if (!checked.ok) return { output: { accepted: false, reason: checked.reason } };
    incomingBids.publish(context, checked.bid);
    return { output: { accepted: true } };
  }

  /** Seller ends the lot. Bids accepted before this call still count. */
  public endAuction(context: Context, request: Closure): RPCResult<BidReceipt> {
    const note = typeof request?.note === "string" ? request.note : "";
    sellerClosures.publish(context, { note });
    return { output: { accepted: true } };
  }
}
declareRPCMethod(AuctionLotFlow, "placeBid", { inputCodec: bidRequestCodec, outputCodec: bidReceiptCodec });
declareRPCMethod(AuctionLotFlow, "endAuction", { inputCodec: closureReceiptCodec, outputCodec: bidReceiptCodec });

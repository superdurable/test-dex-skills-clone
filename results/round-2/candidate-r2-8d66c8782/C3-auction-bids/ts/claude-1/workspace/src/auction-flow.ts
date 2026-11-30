import {
  Attribute,
  AttributeMap,
  booleanCodec,
  Channel,
  Context,
  Flow,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  PersistenceSchema,
  rpc,
  RPCResult,
  Step,
  StepList,
  StepMovement,
  StepOptions,
  StepRef,
  stringCodec,
  Timer,
  voidCodec,
  Wait,
  StepDecision,
} from "@superdurable/dex";

// ---- Business constants -------------------------------------------------
export const NO_BID_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, restarts on every bid
export const RETAINED_BIDS = 2000;
export const PAGE_SIZE = 50;
export const CHUNK_SIZE = 50; // one chunk = one page worth of bids
const MAX_BIDS_PER_BATCH = 50;

// ---- Types --------------------------------------------------------------
export interface LotInput {
  readonly lotId: string;
}
export interface BidRequest {
  readonly bidder: string;
  /** US dollars. */
  readonly amount: number;
}
export interface Bid extends BidRequest {
  /** 0-based position in acceptance order. */
  readonly sequence: number;
}
export type BidResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string };
export type EndResult = BidResult;

export type EndedHow = "ended-by-seller" | "unsold-no-bids-for-30-days";
export interface LotState {
  readonly lotId: string;
  readonly status: "open" | "ended";
  readonly endedHow?: EndedHow;
  readonly closingNote?: string;
  /** Total bids ever accepted and recorded; also the next sequence number. */
  readonly bidCount: number;
  /** Start sequence of the oldest chunk that is still stored. */
  readonly oldestChunkStart: number;
}
interface CloseRequest {
  readonly how: EndedHow;
  readonly note?: string;
}

// ---- Codecs and persistence --------------------------------------------
const bidRequestCodec = jsonCodec<BidRequest>({
  typeName: "BidRequest",
  decode: (v) => v as BidRequest,
});
const bidArrayCodec = jsonCodec<Bid[]>({ typeName: "BidChunk", decode: (v) => v as Bid[] });
const lotInputCodec = jsonCodec<LotInput>({ typeName: "LotInput", decode: (v) => v as LotInput });
const lotStateCodec = jsonCodec<LotState>({ typeName: "LotState", decode: (v) => v as LotState });
const closeCodec = jsonCodec<CloseRequest>({ typeName: "CloseRequest", decode: (v) => v as CloseRequest });
const bidResultCodec = jsonCodec<BidResult>({ typeName: "BidResult", decode: (v) => v as BidResult });

export const lotState = new Attribute("lot-state", lotStateCodec);
/** Set by the seller's end RPC so that later bids are refused. */
export const endRequested = new Attribute("end-requested", booleanCodec);
/** Accepted bids waiting to be recorded; FIFO = acceptance order. */
export const incomingBids = new Channel("incoming-bids", bidRequestCodec);
export const endRequests = new Channel("end-requests", stringCodec);
/** "current" is the mutable chunk; archived chunks are keyed by zero-padded start sequence. */
export const bidChunks = new AttributeMap("bid-chunks", bidArrayCodec);

export const CURRENT = "current";
export const chunkKey = (chunkStart: number): string => String(chunkStart).padStart(12, "0");

// ---- Steps --------------------------------------------------------------

// dex:group group-id:lifecycle group-label:"Lifecycle"
// dex:explanation text:"Marks the lot open and starts waiting for bids."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;
  public getStepType(): string {
    return "OpenLot";
  }
  public execute(context: Context, input: LotInput): StepDecision {
    lotState.set(context, { lotId: input.lotId, status: "open", bidCount: 0, oldestChunkStart: 0 });
    endRequested.set(context, false);
    return goTo(new StepRef("AwaitBids"), undefined);
  }
}

/** Appends bids to the chunked history and drops chunks older than the retention window. */
function recordBids(context: Context, bids: readonly BidRequest[]): LotState {
  const state = lotState.get(context)!;
  if (bids.length === 0) return state;
  let current = [...(bidChunks.get(context, CURRENT) ?? [])];
  let next = state.bidCount;
  for (const b of bids) {
    current.push({ sequence: next, bidder: b.bidder, amount: b.amount });
    next += 1;
    if (current.length === CHUNK_SIZE) {
      bidChunks.set(context, chunkKey(next - CHUNK_SIZE), current); // archive, immutable
      current = [];
    }
  }
  if (current.length === 0) bidChunks.delete(context, CURRENT);
  else bidChunks.set(context, CURRENT, current);

  let oldest = state.oldestChunkStart;
  while (oldest + CHUNK_SIZE <= next - RETAINED_BIDS) {
    bidChunks.delete(context, chunkKey(oldest)); // delete by key; the chunk is fully outside the window
    oldest += CHUNK_SIZE;
  }
  const updated: LotState = { ...state, bidCount: next, oldestChunkStart: oldest };
  lotState.set(context, updated);
  return updated;
}

// dex:group group-id:bids group-label:"Bids"
// dex:explanation text:"Records accepted bids in order, restarting the 30-day window, until the seller ends the lot or 30 days pass without a bid."
class AwaitBids implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string {
    return "AwaitBids";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [bidChunks.load(CURRENT)] };
  }
  public waitFor(): Wait {
    // Bids are declared first: bids accepted before the end request are always recorded first.
    return Wait.anyOf(
      incomingBids.range(1, MAX_BIDS_PER_BATCH),
      endRequests.forOne(),
      Timer.byDuration(NO_BID_WINDOW_MS, "no-bid-window"),
    );
  }
  public execute(context: Context): StepDecision {
    const bids = incomingBids.results(context);
    if (bids.length > 0) {
      recordBids(context, bids);
      return goTo(new StepRef("AwaitBids"), undefined); // fresh 30-day Timer
    }
    const [note] = endRequests.results(context);
    if (note !== undefined) {
      return goTo(new StepRef("EndLot"), { how: "ended-by-seller", note } satisfies CloseRequest);
    }
    return goTo(new StepRef("EndLot"), { how: "unsold-no-bids-for-30-days" } satisfies CloseRequest);
  }
}

// dex:group group-id:lifecycle group-label:"Lifecycle"
// dex:explanation text:"Marks the lot ended and completes once no accepted bid is left unrecorded."
class EndLot implements Step<CloseRequest> {
  public readonly inputCodec = closeCodec;
  public getStepType(): string {
    return "EndLot";
  }
  public execute(context: Context, close: CloseRequest): StepDecision {
    const state = lotState.get(context)!;
    lotState.set(context, { ...state, status: "ended", endedHow: close.how, closingNote: close.note });
    return forceCompleteIfChannelsEmpty(
      close.how,
      StepMovement.of(new StepRef("RecordLateBids"), close),
      incomingBids,
    );
  }
}

// dex:group group-id:bids group-label:"Bids"
// dex:explanation text:"Records bids accepted at the moment of ending, then finishes ending the lot."
class RecordLateBids implements Step<CloseRequest> {
  public readonly inputCodec = closeCodec;
  public getStepType(): string {
    return "RecordLateBids";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [bidChunks.load(CURRENT)] };
  }
  public waitFor(): Wait {
    return Wait.until(incomingBids.range(1, MAX_BIDS_PER_BATCH));
  }
  public execute(context: Context, close: CloseRequest): StepDecision {
    recordBids(context, incomingBids.results(context));
    if (close.how === "unsold-no-bids-for-30-days") {
      // A bid slipped in just as the window closed: the lot is not unsold. Reopen with a fresh window.
      const state = lotState.get(context)!;
      lotState.set(context, { ...state, status: "open", endedHow: undefined, closingNote: undefined });
      return goTo(new StepRef("AwaitBids"), undefined);
    }
    return goTo(new StepRef("EndLot"), close);
  }
}

// ---- Flow ---------------------------------------------------------------
export class AuctionFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly awaitBids = new AwaitBids();
  private readonly endLot = new EndLot();
  private readonly recordLateBids = new RecordLateBids();

  public getFlowType(): string {
    return "AuctionFlow";
  }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.awaitBids, this.endLot, this.recordLateBids);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotState, endRequested, bidChunks],
      channels: [incomingBids, endRequests],
    };
  }

  /** Validates and queues a bid. Never takes a lock, so concurrent bidders never conflict. */
  @rpc({ inputCodec: bidRequestCodec, outputCodec: bidResultCodec })
  public placeBid(context: Context, bid: BidRequest): RPCResult<BidResult> {
    const refusal = validateBid(bid);
    if (refusal) return { output: { accepted: false, reason: refusal } };
    if (endRequested.get(context) === true) {
      return { output: { accepted: false, reason: "The auction has been ended by the seller." } };
    }
    incomingBids.publish(context, { bidder: bid.bidder.trim(), amount: bid.amount });
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: bidResultCodec })
  public endAuction(context: Context, closingNote: string): RPCResult<EndResult> {
    if (endRequested.get(context) === true) {
      return { output: { accepted: false, reason: "The auction is already ending." } };
    }
    endRequested.set(context, true);
    endRequests.publish(context, typeof closingNote === "string" ? closingNote : "");
    return { output: { accepted: true } };
  }
}

export function validateBid(bid: unknown): string | undefined {
  const b = bid as Partial<BidRequest> | null | undefined;
  if (!b || typeof b.bidder !== "string" || b.bidder.trim() === "") return "A bid needs a bidder.";
  if (typeof b.amount !== "number" || !Number.isFinite(b.amount) || b.amount <= 0) {
    return "A bid amount must be a positive number of US dollars.";
  }
  return undefined;
}

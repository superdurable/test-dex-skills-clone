import {
  Attribute,
  AttributeMap,
  Channel,
  Flow,
  PersistenceSchema,
  StepList,
  StepMovement,
  StepOptions,
  Timer,
  Wait,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  rpc,
  stringCodec,
  type Context,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

// ---- Business constants -------------------------------------------------
/** If nobody bids for this long, the lot ends unsold. Every bid restarts it. */
export const UNSOLD_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const PAGE_SIZE = 50;
/** Bids per stored chunk. A multiple of PAGE_SIZE. */
export const CHUNK_SIZE = 500;
/** Archived chunks kept besides the current one: 4 * 500 = 2,000 bids always retained. */
export const ARCHIVED_CHUNKS_KEPT = 4;
const MAX_BIDS_PER_BATCH = 500;

// ---- Types --------------------------------------------------------------
export interface LotInput {
  readonly lotId: string;
}
/** What a bidder sends. Fields are `unknown` because the Flow validates them. */
export interface BidRequest {
  readonly bidder?: unknown;
  readonly amountUsd?: unknown;
}
export interface AcceptedBidMessage {
  readonly bidder: string;
  readonly amountUsd: number;
}
export interface RecordedBid extends AcceptedBidMessage {
  /** 0-based position in acceptance order. */
  readonly sequence: number;
}
export interface BidResponse {
  readonly accepted: boolean;
  readonly reason?: string;
}
export interface EndRequest {
  readonly note?: unknown;
}
export type LotClosure =
  | { readonly kind: "ended-by-seller"; readonly note: string }
  | { readonly kind: "unsold-no-bids" };
export interface Ledger {
  /** Sequence number the next accepted bid gets; also the total accepted so far. */
  readonly nextSequence: number;
  /** Lowest sequence still retained; older bids were dropped. */
  readonly oldestRetainedSequence: number;
}
type CloseRequest = LotClosure;

// ---- Persistence --------------------------------------------------------
const passthrough = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (value) => value as T });

const bidRequestCodec = passthrough<BidRequest>("BidRequest");
const bidResponseCodec = passthrough<BidResponse>("BidResponse");
const endRequestCodec = passthrough<EndRequest>("EndRequest");
const lotInputCodec = passthrough<LotInput>("LotInput");
const closeRequestCodec = passthrough<CloseRequest>("CloseRequest");
const acceptedBidCodec = passthrough<AcceptedBidMessage>("AcceptedBid");

/** "open" or "ended". Set by the Flow only. */
export const lotStatus = new Attribute("lot-status", stringCodec);
export const lotClosure = new Attribute("lot-closure", passthrough<LotClosure>("LotClosure"));
export const lotLedger = new Attribute("lot-ledger", passthrough<Ledger>("Ledger"));
/** Instance "current" is the only mutable chunk; archived chunks are keyed by zero-padded first sequence. */
export const bidChunks = new AttributeMap("bid-chunks", passthrough<RecordedBid[]>("BidChunk"));
const incomingBids = new Channel("incoming-bids", acceptedBidCodec);
const endRequests = new Channel("end-requests", passthrough<{ note: string }>("EndNote"));

export const CURRENT_CHUNK = "current";
export const archivedChunkKey = (firstSequence: number): string => String(firstSequence).padStart(12, "0");
export const chunkStart = (sequence: number): number => Math.floor(sequence / CHUNK_SIZE) * CHUNK_SIZE;
/** Instance key holding `sequence`, given the ledger's next sequence. */
export const chunkKeyFor = (sequence: number, nextSequence: number): string =>
  chunkStart(sequence) === chunkStart(nextSequence) ? CURRENT_CHUNK : archivedChunkKey(chunkStart(sequence));

/** Appends bids in order; archives full chunks and drops chunks beyond the retention. Loads only "current". */
function appendBids(context: Context, messages: readonly AcceptedBidMessage[]): void {
  if (messages.length === 0) return;
  const ledger = lotLedger.get(context) ?? { nextSequence: 0, oldestRetainedSequence: 0 };
  let next = ledger.nextSequence;
  let oldest = ledger.oldestRetainedSequence;
  let current = [...(bidChunks.get(context, CURRENT_CHUNK) ?? [])];
  for (const message of messages) {
    current.push({ sequence: next, bidder: message.bidder, amountUsd: message.amountUsd });
    next += 1;
    if (current.length === CHUNK_SIZE) {
      bidChunks.set(context, archivedChunkKey(next - CHUNK_SIZE), current);
      current = [];
      while ((next - oldest) / CHUNK_SIZE > ARCHIVED_CHUNKS_KEPT) {
        bidChunks.delete(context, archivedChunkKey(oldest));
        oldest += CHUNK_SIZE;
      }
    }
  }
  bidChunks.set(context, CURRENT_CHUNK, current);
  lotLedger.set(context, { nextSequence: next, oldestRetainedSequence: oldest });
}

// ---- Steps --------------------------------------------------------------
// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Marks the lot open and starts waiting for bids."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;
  public getStepType(): string {
    return "OpenLot";
  }
  public execute(context: Context, _input: LotInput): StepDecision {
    lotStatus.set(context, "open");
    lotLedger.set(context, { nextSequence: 0, oldestRetainedSequence: 0 });
    return goTo(AwaitBids, {});
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Records queued bids in order; the seller's end or 30 quiet days closes the lot."
class AwaitBids implements Step<Record<string, never>> {
  public readonly inputCodec = passthrough<Record<string, never>>("Empty");
  public getStepType(): string {
    return "AwaitBids";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [bidChunks.load(CURRENT_CHUNK)] };
  }
  public waitFor(_context: Context, _input: Record<string, never>): Wait {
    // Bids are declared first: when several are ready, queued bids are recorded before an end or a timeout.
    return Wait.anyOf(
      incomingBids.range(1, MAX_BIDS_PER_BATCH),
      endRequests.forOne(),
      Timer.byDuration(UNSOLD_AFTER_MS, "no-bids-deadline"),
    );
  }
  public execute(context: Context, _input: Record<string, never>): StepDecision {
    const bids = incomingBids.results(context);
    if (bids.length > 0) {
      appendBids(context, bids);
      return goTo(AwaitBids, {}); // new execution = fresh 30-day Timer
    }
    if (context.hasTimerFired()) {
      return goTo(CloseLot, { kind: "unsold-no-bids" });
    }
    const [end] = endRequests.results(context);
    return goTo(CloseLot, { kind: "ended-by-seller", note: end?.note ?? "" });
  }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Records the last queued bids, then closes the lot with how it ended."
class CloseLot implements Step<CloseRequest> {
  public readonly inputCodec = closeRequestCodec;
  public getStepType(): string {
    return "CloseLot";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMapInstances: [bidChunks.load(CURRENT_CHUNK)] };
  }
  public waitFor(_context: Context, _input: CloseRequest): Wait {
    return Wait.until(incomingBids.atMost(MAX_BIDS_PER_BATCH)); // takes whatever is queued; never blocks
  }
  public execute(context: Context, input: CloseRequest): StepDecision {
    const late = incomingBids.results(context);
    appendBids(context, late);
    if (input.kind === "unsold-no-bids" && late.length > 0) {
      // A bid arrived just as the 30 days ran out: it counts and restarts the 30 days.
      lotStatus.set(context, "open");
      return goTo(AwaitBids, {});
    }
    lotStatus.set(context, "ended");
    lotClosure.set(context, input);
    // Completes only if no bid was accepted meanwhile; otherwise record it and try again.
    return forceCompleteIfChannelsEmpty(input.kind, StepMovement.of(CloseLot, input), incomingBids);
  }
}

// ---- Flow ---------------------------------------------------------------
export class AuctionLotFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly awaitBids = new AwaitBids();
  private readonly closeLot = new CloseLot();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.awaitBids, this.closeLot);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotStatus, lotClosure, lotLedger, bidChunks],
      channels: [incomingBids, endRequests],
    };
  }

  /** Validates and queues a bid. Publishing needs no lock, so concurrent bidders never conflict. */
  @rpc({ inputCodec: bidRequestCodec, outputCodec: bidResponseCodec })
  public placeBid(context: Context, request: BidRequest): RPCResult<BidResponse> {
    const bidder = typeof request?.bidder === "string" ? request.bidder.trim() : "";
    if (bidder === "") {
      return { output: { accepted: false, reason: "A bid needs a bidder." } };
    }
    const amount = request.amountUsd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return { output: { accepted: false, reason: "The bid amount must be a positive number of US dollars." } };
    }
    if (lotStatus.get(context) === "ended") {
      return { output: { accepted: false, reason: "The auction has ended." } };
    }
    incomingBids.publish(context, { bidder, amountUsd: amount });
    return { output: { accepted: true } };
  }

  /** The seller ends the auction. Bids accepted before this call are still recorded. */
  @rpc({ inputCodec: endRequestCodec, outputCodec: bidResponseCodec })
  public endAuction(context: Context, request: EndRequest): RPCResult<BidResponse> {
    if (lotStatus.get(context) === "ended") {
      return { output: { accepted: false, reason: "The auction has already ended." } };
    }
    const note = typeof request?.note === "string" ? request.note : "";
    endRequests.publish(context, { note });
    return { output: { accepted: true } };
  }
}

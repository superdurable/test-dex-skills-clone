import {
  Attribute,
  AttributeMap,
  Channel,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
  StepList,
  Timer,
  Wait,
  forceCompleteIfChannelsEmpty,
  goTo,
  jsonCodec,
  rpc,
  StepMovement,
} from "@superdurable/dex";

// ---------------------------------------------------------------- model

/** Bids kept per page and per stored chunk. Chunk i holds sequences [i*50, i*50+49]. */
export const BIDS_PER_PAGE = 50;
/** At least this many of the most recent bids are retained (whole chunks, so up to 49 more). */
export const RETAINED_BIDS = 2_000;
/** The lot ends as unsold after this long without a bid. A bid restarts it. */
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;

export interface LotInput {
  readonly lotId: string;
  readonly title: string;
}

export interface BidRequest {
  readonly bidder?: unknown;
  readonly amount?: unknown;
}

/** A recorded bid. `sequence` is the 0-based acceptance order. */
export interface Bid {
  readonly sequence: number;
  readonly bidder: string;
  readonly amountUsd: number;
}

export type PlaceBidResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string };

export type CloseResult = PlaceBidResult;

export interface EndRequest {
  readonly reason: "seller" | "inactivity";
  readonly note?: string;
}

export interface LotState {
  readonly status: "open" | "ended";
  readonly outcome?: "closed_by_seller" | "unsold";
  readonly closingNote?: string;
}

export interface BidLog {
  /** Sequence the next recorded bid gets; also the number of bids ever recorded. */
  readonly nextSequence: number;
  /** Index of the oldest retained chunk. */
  readonly oldestChunk: number;
}

interface AwaitInput {
  readonly ending?: EndRequest;
}

export const chunkKey = (chunkIndex: number): string => String(chunkIndex).padStart(10, "0");
export const chunkOf = (sequence: number): number => Math.floor(sequence / BIDS_PER_PAGE);

// ---------------------------------------------------------------- state

const lotCodec = jsonCodec<LotInput>();
const lotState = new Attribute("lot-state", jsonCodec<LotState>());
const bidLog = new Attribute("bid-log", jsonCodec<BidLog>());
/** Retained bids, oldest first inside each chunk. Only AwaitActivity writes it. */
export const bidChunks = new AttributeMap("bid-chunks", jsonCodec<Bid[]>());
export { lotState, bidLog };

const acceptedBids = new Channel("accepted-bids", jsonCodec<{ bidder: string; amountUsd: number }>());
const closeRequests = new Channel("close-requests", jsonCodec<{ note: string }>());

const awaitCodec = jsonCodec<AwaitInput>();
const endCodec = jsonCodec<EndRequest>();

// ---------------------------------------------------------------- steps

// dex:group group-id:lot-lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Opens the lot: records it as open with an empty bid history."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotCodec;

  public getStepType(): string {
    return "OpenLot";
  }

  public execute(context: Context, _lot: LotInput): StepDecision {
    lotState.set(context, { status: "open" });
    bidLog.set(context, { nextSequence: 0, oldestChunk: 0 });
    return goTo(AwaitActivity, {});
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Waits for bids, a seller close or 30 quiet days; records each batch of bids in order and loops."
class AwaitActivity implements Step<AwaitInput> {
  public readonly inputCodec = awaitCodec;

  public getStepType(): string {
    return "AwaitActivity";
  }

  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [bidChunks] };
  }

  public waitFor(_context: Context, input: AwaitInput): Wait {
    if (input.ending) {
      // The lot is ending: only drain bids that were accepted before the end.
      return Wait.until(acceptedBids.atLeast(1));
    }
    // Declared first, so bids accepted before a close or the timer win and are recorded first.
    return Wait.anyOf(
      acceptedBids.atLeast(1),
      closeRequests.forOne(),
      Timer.byDuration(INACTIVITY_MS, "lot-inactivity"),
    );
  }

  public execute(context: Context, input: AwaitInput): StepDecision {
    const bids = acceptedBids.results(context);
    if (bids.length > 0) {
      recordBids(context, bids);
      if (input.ending) {
        return goTo(EndLot, input.ending);
      }
      if (lotState.get(context)?.status !== "open") {
        lotState.set(context, { status: "open" }); // an inactivity end lost a race with a new bid
      }
      return goTo(AwaitActivity, {}); // a new execution starts a fresh 30-day Timer
    }
    const [close] = closeRequests.results(context);
    if (close) {
      return goTo(EndLot, { reason: "seller", note: close.note } satisfies EndRequest);
    }
    return goTo(EndLot, { reason: "inactivity" } satisfies EndRequest);
  }
}

// dex:group group-id:lot-lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Ends the lot once no accepted bid is left unrecorded, and records how it ended."
class EndLot implements Step<EndRequest> {
  public readonly inputCodec = endCodec;

  public getStepType(): string {
    return "EndLot";
  }

  public execute(context: Context, request: EndRequest): StepDecision {
    if (acceptedBids.size(context) > 0) {
      // A bid was accepted before the end and is not recorded yet: record it first.
      // An inactivity end is cancelled by the bid, because a bid restarts the 30 days.
      return goTo(AwaitActivity, request.reason === "seller" ? { ending: request } : {});
    }
    const ended: LotState =
      request.reason === "seller"
        ? { status: "ended", outcome: "closed_by_seller", closingNote: request.note }
        : { status: "ended", outcome: "unsold" };
    lotState.set(context, ended);
    // Atomic re-check: a bid accepted during this Execute keeps the lot open for one more round.
    return forceCompleteIfChannelsEmpty(
      ended,
      StepMovement.of(AwaitActivity, request.reason === "seller" ? { ending: request } : {}),
      acceptedBids,
    );
  }
}

/** Appends a batch to the chunked history, then drops chunks beyond the retention window. */
function recordBids(context: Context, batch: readonly { bidder: string; amountUsd: number }[]): void {
  const log = bidLog.get(context) as BidLog;
  let next = log.nextSequence;
  const touched = new Map<number, Bid[]>();
  for (const accepted of batch) {
    const chunk = chunkOf(next);
    let bids = touched.get(chunk);
    if (!bids) {
      bids = [...(bidChunks.get(context, chunkKey(chunk)) ?? [])];
      touched.set(chunk, bids);
    }
    bids.push({ sequence: next, bidder: accepted.bidder, amountUsd: accepted.amountUsd });
    next += 1;
  }
  const oldestChunk = Math.max(log.oldestChunk, chunkOf(Math.max(0, next - RETAINED_BIDS)));
  for (const [chunk, bids] of touched) {
    if (chunk >= oldestChunk) {
      bidChunks.set(context, chunkKey(chunk), bids);
    }
  }
  for (let expired = log.oldestChunk; expired < oldestChunk; expired++) {
    bidChunks.delete(context, chunkKey(expired));
  }
  bidLog.set(context, { nextSequence: next, oldestChunk });
}

// ---------------------------------------------------------------- flow

// dex:group group-id:lot-lifecycle group-label:"Lot lifecycle"
export class AuctionLotFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly awaitActivity = new AwaitActivity();
  private readonly endLot = new EndLot();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }

  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.awaitActivity, this.endLot);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotState, bidLog, bidChunks],
      channels: [acceptedBids, closeRequests],
    };
  }

  /** Validates and queues a bid. Takes no lock, so concurrent bidders never conflict. */
  @rpc({ inputCodec: jsonCodec<BidRequest>(), outputCodec: jsonCodec<PlaceBidResult>() })
  public placeBid(context: Context, request: BidRequest): RPCResult<PlaceBidResult> {
    const bidder = typeof request?.bidder === "string" ? request.bidder.trim() : "";
    if (bidder === "") {
      return { output: { accepted: false, reason: "A bid needs a bidder." } };
    }
    const amount = request.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return { output: { accepted: false, reason: "The bid amount must be a positive number of US dollars." } };
    }
    if (lotState.get(context)?.status === "ended") {
      return { output: { accepted: false, reason: "The auction has ended." } };
    }
    acceptedBids.publish(context, { bidder, amountUsd: amount });
    return { output: { accepted: true } };
  }

  /** Queues the seller's close request; bids accepted earlier are still recorded first. */
  @rpc({ inputCodec: jsonCodec<{ note?: unknown }>(), outputCodec: jsonCodec<CloseResult>() })
  public closeAuction(context: Context, request: { note?: unknown }): RPCResult<CloseResult> {
    const note = typeof request?.note === "string" ? request.note.trim() : "";
    if (note === "") {
      return { output: { accepted: false, reason: "Closing the auction needs a closing note." } };
    }
    if (lotState.get(context)?.status === "ended") {
      return { output: { accepted: false, reason: "The auction has already ended." } };
    }
    closeRequests.publish(context, { note });
    return { output: { accepted: true } };
  }
}

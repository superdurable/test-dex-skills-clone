import {
  Attribute,
  AttributeMap,
  Channel,
  StepList,
  StepMovement,
  Timer,
  Wait,
  doubleCodec,
  forceCompleteIfChannelsEmpty,
  goTo,
  goToMany,
  jsonCodec,
  stringCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

/** Bids per stored chunk and per page. */
export const CHUNK_SIZE = 50;
/** Newest bids that are always kept. Older whole chunks may be dropped. */
export const KEEP_BIDS = 2000;
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;

export interface LotInput {
  readonly title: string;
}
/** A bid as published by `placeBid`, before it has a position. */
export interface BidMessage {
  readonly bidder: string;
  readonly amount: number;
  readonly placedAt: number;
}
/** An accepted bid. `seq` is its 0-based acceptance order. */
export interface Bid extends BidMessage {
  readonly seq: number;
}
export interface BidReceipt {
  readonly accepted: boolean;
  readonly reason?: string;
}
export type Outcome = "ended_by_seller" | "unsold";

export function validateBid(input: unknown): string | undefined {
  const bid = (input ?? {}) as { bidder?: unknown; amount?: unknown };
  if (typeof bid.bidder !== "string" || bid.bidder.trim() === "") {
    return "a bid needs a bidder";
  }
  if (typeof bid.amount !== "number" || !Number.isFinite(bid.amount) || bid.amount <= 0) {
    return "the bid amount must be a positive number of US dollars";
  }
  return undefined;
}

const lotTitle = new Attribute("lot-title", stringCodec);
const totalBids = new Attribute("total-bids", doubleCodec);
const outcomeAttr = new Attribute("outcome", stringCodec);
const closingNote = new Attribute("closing-note", stringCodec);
/** Bid chunks keyed by chunk number: chunk k holds seq k*50 .. k*50+49. */
export const bidChunks = new AttributeMap("bid-chunks", jsonCodec<Bid[]>());
const bids = new Channel("bids", jsonCodec<BidMessage>());
const endRequests = new Channel("end-requests", stringCodec);

export { lotTitle, totalBids, outcomeAttr, closingNote };

/** First chunk number that is still retained once `total` bids exist. */
export function firstKeptChunk(total: number): number {
  return Math.max(0, Math.floor((total - KEEP_BIDS) / CHUNK_SIZE));
}

interface ApplyState {
  readonly nextSeq: number;
  /** Set once the seller ended the auction: drain the remaining bids, then close. */
  readonly ending?: { readonly note: string };
}
interface CloseState {
  readonly nextSeq: number;
  readonly outcome: Outcome;
  readonly note: string;
}

function applyOptions(nextSeq: number): StepOptions {
  const c = Math.floor(nextSeq / CHUNK_SIZE);
  const keys = new Set([c, c + 1, firstKeptChunk(nextSeq)]);
  const loads = [];
  for (const k of keys) {
    loads.push(bidChunks.load(String(k)));
  }
  return { executeLoadAttributeMapInstances: loads };
}

// dex:group group-id:setup group-label:"Open"
// dex:explanation text:"Records the lot and starts accepting bids."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = jsonCodec<LotInput>();
  public getStepType(): string {
    return "OpenLot";
  }
  public execute(context: Context, input: LotInput): StepDecision {
    lotTitle.set(context, input.title ?? "");
    totalBids.set(context, 0);
    return goToMany(StepMovement.of(ApplyBids, { nextSeq: 0 }, applyOptions(0)));
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Records waiting bids in order, restarting the inactivity timer, until the seller ends the lot or 30 days pass without a bid."
class ApplyBids implements Step<ApplyState> {
  public readonly inputCodec = jsonCodec<ApplyState>();
  public constructor(private readonly inactivityMs: number) {}
  public getStepType(): string {
    return "ApplyBids";
  }
  public getStepOptions(): StepOptions {
    return applyOptions(0);
  }
  public waitFor(_context: Context, state: ApplyState): Wait {
    if (state.ending) {
      return Wait.until(bids.atMost(CHUNK_SIZE));
    }
    return Wait.anyOf(
      Timer.byDuration(this.inactivityMs, "inactivity"),
      bids.range(1, CHUNK_SIZE),
      endRequests.forOne(),
    );
  }
  public execute(context: Context, state: ApplyState): StepDecision {
    const messages = bids.results(context);
    if (messages.length > 0) {
      const oldMin = firstKeptChunk(state.nextSeq);
      const touched = new Map<number, Bid[]>();
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i]!;
        const seq = state.nextSeq + i;
        const k = Math.floor(seq / CHUNK_SIZE);
        let chunk = touched.get(k);
        if (chunk === undefined) {
          chunk = [...(bidChunks.get(context, String(k)) ?? [])];
          touched.set(k, chunk);
        }
        chunk.push({ seq, ...message });
      }
      for (const [k, chunk] of touched) {
        bidChunks.set(context, String(k), chunk);
      }
      const total = state.nextSeq + messages.length;
      for (let k = oldMin; k < firstKeptChunk(total); k++) {
        bidChunks.delete(context, String(k));
      }
      totalBids.set(context, total);
      const next: ApplyState = { nextSeq: total, ...(state.ending ? { ending: state.ending } : {}) };
      if (state.ending && messages.length < CHUNK_SIZE) {
        return goToMany(StepMovement.of(CloseAuction, closeState(total, "ended_by_seller", state.ending.note)));
      }
      return goToMany(StepMovement.of(ApplyBids, next, applyOptions(total)));
    }
    if (state.ending) {
      return goTo(CloseAuction, closeState(state.nextSeq, "ended_by_seller", state.ending.note));
    }
    const [note] = endRequests.results(context);
    if (note !== undefined) {
      // Bids accepted before the end still count: drain them, then close.
      return goToMany(StepMovement.of(ApplyBids, { nextSeq: state.nextSeq, ending: { note } }, applyOptions(state.nextSeq)));
    }
    return goTo(CloseAuction, closeState(state.nextSeq, "unsold", ""));
  }
}

function closeState(nextSeq: number, outcome: Outcome, note: string): CloseState {
  return { nextSeq, outcome, note };
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Ends the lot only if no bid is waiting at that moment; otherwise goes back to record the waiting bids."
class CloseAuction implements Step<CloseState> {
  public readonly inputCodec = jsonCodec<CloseState>();
  public getStepType(): string {
    return "CloseAuction";
  }
  public execute(context: Context, state: CloseState): StepDecision {
    outcomeAttr.set(context, state.outcome);
    closingNote.set(context, state.note);
    const fallback =
      state.outcome === "ended_by_seller"
        ? StepMovement.of(ApplyBids, { nextSeq: state.nextSeq, ending: { note: state.note } }, applyOptions(state.nextSeq))
        : StepMovement.of(ApplyBids, { nextSeq: state.nextSeq }, applyOptions(state.nextSeq));
    return forceCompleteIfChannelsEmpty(
      { outcome: state.outcome, note: state.note, totalBids: state.nextSeq },
      fallback,
      bids,
    );
  }
}

export class AuctionFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly applyBids: ApplyBids;
  private readonly closeAuction = new CloseAuction();

  public constructor(inactivityMs: number = INACTIVITY_MS) {
    this.applyBids = new ApplyBids(inactivityMs);
  }
  public getFlowType(): string {
    return "AuctionFlow";
  }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.applyBids, this.closeAuction);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotTitle, totalBids, outcomeAttr, closingNote, bidChunks],
      channels: [bids, endRequests],
    };
  }

  /** Never locks, so concurrent bidders never conflict: the bid is queued in acceptance order. */
  @rpc({ outputCodec: jsonCodec<BidReceipt>() })
  public placeBid(context: Context, input: { bidder: string; amount: number; placedAt: number }): RPCResult<BidReceipt> {
    const reason = validateBid(input);
    if (reason !== undefined) {
      return { output: { accepted: false, reason } };
    }
    bids.publish(context, { bidder: input.bidder.trim(), amount: input.amount, placedAt: input.placedAt });
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: jsonCodec<BidReceipt>() })
  public endAuction(context: Context, note: string): RPCResult<BidReceipt> {
    endRequests.publish(context, note);
    return { output: { accepted: true } };
  }
}

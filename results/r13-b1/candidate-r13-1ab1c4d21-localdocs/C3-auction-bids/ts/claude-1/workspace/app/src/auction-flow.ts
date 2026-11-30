import {
  Attribute, AttributeMap, Channel, StepList, StepMovement, Timer, Wait, forceCompleteIfChannelsEmpty, goTo,
  jsonCodec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
export const PAGE_SIZE = 50;
export const RETAINED_BIDS = 2000;
const RETAINED_CHUNKS = RETAINED_BIDS / PAGE_SIZE; // 40 full chunks, plus the unarchived tail

export interface LotInput { readonly lotId: string }
/** What a bidder submits. */
export interface BidRequest { readonly bidder: string; readonly amountUsd: number }
/** A bid admitted by the RPC, waiting in the Channel for the single recording Step. */
interface AdmittedBid extends BidRequest { readonly acceptedAtMs: number }
/** A recorded bid. `seq` is 1-based acceptance order, gap-free. */
export interface Bid extends AdmittedBid { readonly seq: number }
export interface BidResult { readonly accepted: boolean; readonly reason?: string }
export interface EndRequest { readonly note: string }
export interface EndResult { readonly ended: boolean; readonly reason?: string }
export type LotStatus =
  | { readonly state: "open" }
  | { readonly state: "ended"; readonly outcome: "ended-by-seller" | "unsold"; readonly note?: string };
export interface Meta { readonly total: number }

const passthrough = <T>(name: string) => jsonCodec<T>({ typeName: name, decode: (v) => v as T });

export const lotStatus = new Attribute("lot-status", passthrough<LotStatus>("LotStatus"));
/** Number of bids ever accepted (the sequence of the newest bid). */
export const lotMeta = new Attribute("lot-meta", passthrough<Meta>("Meta"));
/** Newest bids not yet archived in a full chunk (fewer than PAGE_SIZE). */
export const lotTail = new Attribute("lot-tail", passthrough<Bid[]>("BidList"));
/** Immutable chunks of exactly PAGE_SIZE bids; instance key = zero-padded chunk index. */
export const lotChunks = new AttributeMap("lot-chunks", passthrough<Bid[]>("BidList"));
const bidsChannel = new Channel("bids", passthrough<AdmittedBid>("AdmittedBid"));
const endChannel = new Channel("end-requests", passthrough<EndRequest>("EndRequest"));

export const chunkKey = (index: number): string => String(index).padStart(10, "0");

/** Appends a batch (already in acceptance order) and archives/prunes chunks. Single writer only. */
function record(context: Context, batch: readonly AdmittedBid[]): void {
  if (batch.length === 0) return;
  const total = lotMeta.get(context)?.total ?? 0;
  const tail = [...(lotTail.get(context) ?? [])];
  batch.forEach((b, i) => tail.push({ ...b, seq: total + i + 1 }));
  let archived = total - (lotTail.get(context) ?? []).length; // multiple of PAGE_SIZE
  while (tail.length >= PAGE_SIZE) {
    const chunk = tail.splice(0, PAGE_SIZE);
    const index = archived / PAGE_SIZE;
    lotChunks.set(context, chunkKey(index), chunk);
    if (index >= RETAINED_CHUNKS) lotChunks.delete(context, chunkKey(index - RETAINED_CHUNKS));
    archived += PAGE_SIZE;
  }
  lotTail.set(context, tail);
  lotMeta.set(context, { total: total + batch.length });
}

function closeDecision(context: Context, fallback: Step<LotInput>, input: LotInput): StepDecision {
  return forceCompleteIfChannelsEmpty(lotStatus.get(context), StepMovement.of(fallback, input), bidsChannel);
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Records bids in order and ends the lot on the seller's request or after 30 quiet days."
class CollectBids implements Step<LotInput> {
  public readonly inputCodec = passthrough<LotInput>("LotInput");
  public constructor(private readonly drain: () => Step<LotInput>) {}
  public getStepType(): string { return "CollectBids"; }

  public waitFor(_context: Context, _input: LotInput): Wait {
    // A fresh 30-day Timer every loop: each recorded bid restarts the countdown.
    return Wait.anyOf(
      bidsChannel.atLeast(1),
      endChannel.forOne(),
      Timer.byDuration(THIRTY_DAYS_MS, "unsold-deadline"),
    );
  }

  public execute(context: Context, input: LotInput): StepDecision {
    if (context.hasTimerFired()) {
      lotStatus.set(context, { state: "ended", outcome: "unsold" });
      return closeDecision(context, this.drain(), input);
    }
    const batch = bidsChannel.results(context);
    if (batch.length > 0) {
      record(context, batch); // bids first: bids accepted before an end request always count
      return goTo(CollectBids, input);
    }
    const [end] = endChannel.results(context);
    lotStatus.set(context, { state: "ended", outcome: "ended-by-seller", note: end?.note });
    return closeDecision(context, this.drain(), input);
  }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"After the lot ended, records bids that were accepted but not yet recorded, then closes."
class DrainBids implements Step<LotInput> {
  public readonly inputCodec = passthrough<LotInput>("LotInput");
  public getStepType(): string { return "DrainBids"; }

  public waitFor(_context: Context, _input: LotInput): Wait {
    return Wait.until(bidsChannel.atMost(1000)); // ready at once, takes whatever is pending
  }

  public execute(context: Context, input: LotInput): StepDecision {
    record(context, bidsChannel.results(context));
    return closeDecision(context, this, input);
  }
}

export class AuctionFlow implements Flow<LotInput> {
  private readonly drainBids = new DrainBids();
  private readonly collectBids = new CollectBids(() => this.drainBids);

  public getFlowType(): string { return "AuctionFlow"; }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.collectBids).otherSteps(this.drainBids);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotStatus, lotMeta, lotTail, lotChunks],
      channels: [bidsChannel, endChannel],
    };
  }

  /**
   * Admission is lock-free: validate, then publish. Concurrent bidders never conflict, and the
   * single recording Step fixes the acceptance order. Once the Flow starts closing, a publish
   * fails with FlowClosingError, so a bid is either recorded or refused, never lost.
   */
  @rpc({ inputCodec: passthrough<BidRequest>("BidRequest"), outputCodec: passthrough<BidResult>("BidResult") })
  public placeBid(context: Context, bid: BidRequest): RPCResult<BidResult> {
    const bidder = typeof bid?.bidder === "string" ? bid.bidder.trim() : "";
    if (bidder === "") return { output: { accepted: false, reason: "a bid needs a bidder" } };
    const amount = bid.amountUsd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return { output: { accepted: false, reason: "the bid amount must be a positive number of US dollars" } };
    }
    if (lotStatus.get(context)?.state !== "open") {
      return { output: { accepted: false, reason: "the auction has ended" } };
    }
    bidsChannel.publish(context, { bidder, amountUsd: amount, acceptedAtMs: Date.now() });
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: passthrough<EndRequest>("EndRequest"), outputCodec: passthrough<EndResult>("EndResult") })
  public endAuction(context: Context, request: EndRequest): RPCResult<EndResult> {
    if (lotStatus.get(context)?.state !== "open") {
      return { output: { ended: false, reason: "the auction has already ended" } };
    }
    endChannel.publish(context, { note: String(request?.note ?? "") });
    return { output: { ended: true } };
  }
}

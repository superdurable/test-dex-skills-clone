import {
  Attribute, AttributeMap, Channel, StepList, StepMovement, Timer, Wait,
  declareRPCMethod, doubleCodec, forceCompleteIfChannelsEmpty, goTo, goToMany,
  jsonCodec, stringCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

/** One lot = one Flow; the Flow ID is the lot ID. */
export const NO_BID_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;
export const PAGE_SIZE = 50;
export const KEPT_BIDS = 2000;
/** Chunks of PAGE_SIZE bids; 41 chunks always cover the newest 2000 bids. */
export const KEPT_CHUNKS = Math.ceil(KEPT_BIDS / PAGE_SIZE) + 1;
const BATCH = 50; // at most one chunk boundary is crossed per batch

export type LotStatus = "open" | "ended" | "unsold";

export interface BidRequest { readonly bidder: string; readonly amount: number }
export interface BidReceipt { readonly accepted: boolean; readonly reason?: string }
export interface Bid { readonly seq: number; readonly bidder: string; readonly amount: number; readonly acceptedAt: string }

type Command =
  | { readonly kind: "bid"; readonly bidder: string; readonly amount: number; readonly acceptedAt: string }
  | { readonly kind: "end" };

interface CollectState { readonly draining: boolean }
export interface EndReceipt { readonly ended: boolean; readonly reason?: string }

const commandCodec = jsonCodec<Command>({ typeName: "LotCommand" });
const stateCodec = jsonCodec<CollectState>({ typeName: "CollectState" });
const emptyCodec = jsonCodec<Record<string, never>>({ typeName: "Empty" });

export const lotStatus = new Attribute("lot-status", stringCodec);
export const closingNote = new Attribute("closing-note", stringCodec);
export const totalBids = new Attribute("total-bids", doubleCodec);
/** Chunk k holds bids with seq in [k*50, k*50+49]. Only the newest KEPT_CHUNKS exist. */
export const bidChunks = new AttributeMap("bid-chunks", jsonCodec<Bid[]>({ typeName: "BidChunk" }));
/** Bids and the end command share one Channel so they have one total order. */
export const commands = new Channel("lot-commands", commandCodec);

export function chunkOf(seq: number): number { return Math.floor(seq / PAGE_SIZE); }

function collectOptions(total: number): StepOptions {
  const c = chunkOf(total);
  return {
    executeLoadAttributeMapInstances: [bidChunks.load(String(c)), bidChunks.load(String(c + 1))],
  };
}
function collectMove(total: number, draining: boolean): StepMovement<CollectState> {
  return StepMovement.of(CollectBids, { draining }, collectOptions(total));
}

class CollectBids implements Step<CollectState> {
  public readonly inputCodec = stateCodec;
  public getStepType(): string { return "CollectBids"; }
  public getStepOptions(): StepOptions { return collectOptions(0); }

  public waitFor(_c: Context, input: CollectState): Wait {
    const messages = commands.range(1, BATCH, "commands");
    // Each new loop iteration is a new Timer, so every batch of bids restarts the 30 days.
    return input.draining
      ? Wait.until(messages)
      : Wait.anyOf(messages, Timer.byDuration(NO_BID_TIMEOUT_MS, "no-bid-30-days"));
  }

  public execute(context: Context, input: CollectState): StepDecision {
    const batch = commands.results(context);
    let total = totalBids.get(context) ?? 0;
    if (batch.length === 0) {
      // Timer won (it outranks a ready Channel in a tie, so re-check in ExpireLot).
      return goTo(ExpireLot, {});
    }
    const oldTotal = total;
    const touched = new Map<number, Bid[]>();
    let sawEnd = false;
    for (const cmd of batch) {
      if (cmd.kind === "end") { sawEnd = true; continue; }
      const k = chunkOf(total);
      let chunk = touched.get(k);
      if (!chunk) { chunk = [...(bidChunks.get(context, String(k)) ?? [])]; touched.set(k, chunk); }
      chunk.push({ seq: total, bidder: cmd.bidder, amount: cmd.amount, acceptedAt: cmd.acceptedAt });
      total++;
    }
    for (const [k, chunk] of touched) bidChunks.set(context, String(k), chunk);
    if (total > oldTotal) {
      totalBids.set(context, total);
      // Drop chunks older than the newest KEPT_CHUNKS.
      const oldLast = oldTotal > 0 ? chunkOf(oldTotal - 1) : -1;
      const newLast = chunkOf(total - 1);
      for (let k = Math.max(0, oldLast - KEPT_CHUNKS + 1); k <= newLast - KEPT_CHUNKS; k++) {
        bidChunks.delete(context, String(k));
      }
    }
    if (sawEnd || input.draining) {
      // Everything accepted before (and racing with) the end is recorded before the lot closes.
      return forceCompleteIfChannelsEmpty("ended", collectMove(total, true), commands);
    }
    return goToMany(collectMove(total, false));
  }
}

/** Timer path. Takes the status lock so it is ordered against the seller's end RPC; no external calls. */
class ExpireLot implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  public getStepType(): string { return "ExpireLot"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [lotStatus.lock()] }; }

  public execute(context: Context): StepDecision {
    const total = totalBids.get(context) ?? 0;
    if (lotStatus.get(context) !== "open" || commands.size(context) > 0) {
      // A bid or the end arrived with the Timer: it is handled first.
      return goToMany(collectMove(total, lotStatus.get(context) !== "open"));
    }
    lotStatus.set(context, "unsold");
    return forceCompleteIfChannelsEmpty("unsold", StepMovement.of(ResumeBidding, {}), commands);
  }
}

/** Only reached if a bid slipped in between ExpireLot's snapshot and its commit. */
class ResumeBidding implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  public getStepType(): string { return "ResumeBidding"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [lotStatus.lock()] }; }
  public execute(context: Context): StepDecision {
    const total = totalBids.get(context) ?? 0;
    if (lotStatus.get(context) === "unsold") lotStatus.set(context, "open");
    return goToMany(collectMove(total, lotStatus.get(context) !== "open"));
  }
}

export class AuctionLotFlow implements Flow<CollectState> {
  private readonly collect = new CollectBids();
  private readonly expire = new ExpireLot();
  private readonly resume = new ResumeBidding();

  public getFlowType(): string { return "AuctionLotFlow"; }
  public getSteps(): StepList<CollectState> {
    return StepList.startStep(this.collect).otherSteps(this.expire, this.resume);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [lotStatus, closingNote, totalBids, bidChunks], channels: [commands] };
  }

  /** No lock: concurrent bidders only append to the Channel, so none is refused for another's bid. */
  public placeBid(context: Context, request: BidRequest): RPCResult<BidReceipt> {
    const reason = invalidReason(request);
    if (reason) return { output: { accepted: false, reason } };
    if (lotStatus.get(context) !== "open") return { output: { accepted: false, reason: "lot is not open" } };
    commands.publish(context, {
      kind: "bid", bidder: request.bidder, amount: request.amount, acceptedAt: new Date().toISOString(),
    });
    return { output: { accepted: true } };
  }

  /** Seller-only action; contends only with other end/expire calls, never with bids. */
  public endAuction(context: Context, note: string): RPCResult<EndReceipt> {
    if (lotStatus.get(context) !== "open") return { output: { ended: false, reason: "lot already ended" } };
    lotStatus.set(context, "ended");
    closingNote.set(context, note);
    commands.publish(context, { kind: "end" });
    return { output: { ended: true } };
  }
}

export function invalidReason(r: BidRequest | undefined): string | undefined {
  if (!r || typeof r.bidder !== "string" || r.bidder.trim() === "") return "a bid needs a bidder";
  if (typeof r.amount !== "number" || !Number.isFinite(r.amount) || r.amount <= 0) {
    return "bid amount must be a positive number of US dollars";
  }
  return undefined;
}

declareRPCMethod(AuctionLotFlow, "placeBid", {
  inputCodec: jsonCodec<BidRequest>({ typeName: "BidRequest" }),
  outputCodec: jsonCodec<BidReceipt>({ typeName: "BidReceipt" }),
});
declareRPCMethod(AuctionLotFlow, "endAuction", {
  inputCodec: stringCodec,
  outputCodec: jsonCodec<EndReceipt>({ typeName: "EndReceipt" }),
  lockAttributes: [lotStatus.lock()],
});

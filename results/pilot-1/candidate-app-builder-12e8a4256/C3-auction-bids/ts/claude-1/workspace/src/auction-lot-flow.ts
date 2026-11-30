import {
  AsyncContext,
  Attribute,
  AttributeMap,
  Channel,
  Context,
  Flow,
  InitialAttribute,
  PersistenceSchema,
  RPCResult,
  Step,
  StepDecision,
  StepList,
  StepMovement,
  StepOptions,
  Timer,
  Wait,
  forceCompleteIfChannelsEmpty,
  goToMany,
  jsonCodec,
  rpc,
  stringCodec,
} from "@superdurable/dex";

// ---- Domain constants ------------------------------------------------------

export const RETAINED_BIDS = 2_000;
export const PAGE_SIZE = 50;
export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
/** Bids stored per chunk. A batch never exceeds one chunk, so it touches at most two chunks. */
export const CHUNK_SIZE = 100;
export const MAX_BATCH = CHUNK_SIZE;

export type LotOutcome = "open" | "ended" | "unsold";

export interface Bid {
  /** Zero-based position in acceptance order. */
  readonly seq: number;
  readonly bidder: string;
  readonly amountUsd: number;
  readonly acceptedAtMs: number;
}

/** What travels through the intake Channel: a bid before it receives its sequence number. */
interface PendingBid {
  readonly bidder: string;
  readonly amountUsd: number;
  readonly acceptedAtMs: number;
}

export interface LotInput {
  readonly lotId: string;
}

export type PlaceBidResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "invalid-bidder" | "invalid-amount" | "lot-not-open" };

export interface EndAuctionInput {
  readonly closingNote: string;
}

export interface EndAuctionResult {
  readonly ended: boolean;
  readonly outcome: LotOutcome;
}

export interface PlaceBidInput {
  readonly bidder?: unknown;
  readonly amountUsd?: unknown;
}

export interface BidPage {
  /** Newest first. */
  readonly bids: readonly Bid[];
  /** Pass as `before` to get the next older page; undefined when no older retained bid exists. */
  readonly nextBefore?: number;
}

export interface GetBidPageInput {
  /** Exclusive upper bound on `seq`. */
  readonly before: number;
}

// ---- Durable state ---------------------------------------------------------

const outcome = new Attribute("outcome", stringCodec);
const closingNote = new Attribute("closing-note", stringCodec);
/** Number of bids recorded so far; also the next sequence number. */
const recordedBidCount = new Attribute("recorded-bid-count", jsonCodec<number>());
/** The newest PAGE_SIZE bids, so the first page needs no chunk load. */
const newestBids = new Attribute("newest-bids", jsonCodec<readonly Bid[]>());
/** Bids in fixed-size chunks keyed by zero-padded chunk number. Old chunks are deleted. */
const bidChunks = new AttributeMap("bid-chunks", jsonCodec<readonly Bid[]>());
/**
 * Accepted bids in acceptance order. Publishing takes no lock, so concurrent bidders never conflict.
 * A single Step consumes it.
 */
const incomingBids = new Channel("incoming-bids", jsonCodec<PendingBid>());
const endRequests = new Channel("end-requests", stringCodec);

// ---- Chunk helpers ---------------------------------------------------------

export function chunkKey(chunkIndex: number): string {
  return String(chunkIndex).padStart(10, "0");
}

export function retainedFloor(total: number): number {
  return Math.max(0, total - RETAINED_BIDS);
}

/** Chunk keys holding sequence numbers in [from, toExclusive). */
export function chunkKeysCovering(from: number, toExclusive: number): string[] {
  if (toExclusive <= from) return [];
  const keys: string[] = [];
  for (let c = Math.floor(from / CHUNK_SIZE); c <= Math.floor((toExclusive - 1) / CHUNK_SIZE); c++) {
    keys.push(chunkKey(c));
  }
  return keys;
}

/** The chunks a batch that starts at `nextSeq` may write. */
function writeOptions(nextSeq: number): StepOptions {
  return {
    executeLoadAttributeMapInstances: chunkKeysCovering(nextSeq, nextSeq + MAX_BATCH).map((k) => bidChunks.load(k)),
    executeLockAttributes: [outcome.lock()],
  };
}

/** Appends `pending` to storage, trims old chunks, and returns the new total. */
function recordBids(context: Context, nextSeq: number, pending: readonly PendingBid[]): number {
  if (pending.length === 0) return nextSeq;
  const recorded: Bid[] = pending.map((p, i) => ({ seq: nextSeq + i, ...p }));
  const newTotal = nextSeq + recorded.length;

  const byChunk = new Map<string, Bid[]>();
  for (const bid of recorded) {
    const key = chunkKey(Math.floor(bid.seq / CHUNK_SIZE));
    let list = byChunk.get(key);
    if (list === undefined) {
      list = [...(bidChunks.get(context, key) ?? [])];
      byChunk.set(key, list);
    }
    list.push(bid);
  }
  for (const [key, list] of byChunk) bidChunks.set(context, key, list);

  // Drop chunks that lie entirely below the retained window.
  const oldCut = Math.floor(retainedFloor(nextSeq) / CHUNK_SIZE);
  const newCut = Math.floor(retainedFloor(newTotal) / CHUNK_SIZE);
  for (let c = oldCut; c < newCut; c++) bidChunks.delete(context, chunkKey(c));

  newestBids.set(context, [...(newestBids.get(context) ?? []), ...recorded].slice(-PAGE_SIZE));
  recordedBidCount.set(context, newTotal);
  return newTotal;
}

// ---- Steps -----------------------------------------------------------------

interface CursorInput {
  readonly nextSeq: number;
}
interface DrainInput extends CursorInput {
  readonly reason: "ended" | "unsold";
}
const cursorCodec = jsonCodec<CursorInput>();
const drainCodec = jsonCodec<DrainInput>();
const lotInputCodec = jsonCodec<LotInput>();

// dex:group group-id:open group-label:"Open"
// dex:explanation text:"Mark the lot open and start collecting bids."
class OpenLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;
  public getStepType(): string {
    return "OpenLot";
  }
  public execute(context: Context, _input: LotInput): StepDecision {
    return goToMany(StepMovement.of<CursorInput>(RecordBids, { nextSeq: 0 }, writeOptions(0)));
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Record accepted bids in order, or close the lot when the seller ends it or 30 quiet days pass."
class RecordBids implements Step<CursorInput> {
  public readonly inputCodec = cursorCodec;
  public getStepType(): string {
    return "RecordBids";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5 } };
  }
  /** A new Timer per run of this Step is what restarts the 30 days after every bid batch. */
  public waitFor(_context: Context, _input: CursorInput): Wait {
    return Wait.anyOf(
      incomingBids.range(1, MAX_BATCH),
      endRequests.forOne(),
      Timer.byDuration(INACTIVITY_MS, "inactivity"),
    );
  }
  public execute(context: Context, input: CursorInput): StepDecision {
    const nextSeq = recordBids(context, input.nextSeq, incomingBids.results(context));
    const next = (): StepDecision =>
      goToMany(StepMovement.of<CursorInput>(RecordBids, { nextSeq }, writeOptions(nextSeq)));

    if (outcome.get(context) === "ended") return drain("ended", nextSeq);
    if (context.hasTimerFired()) {
      // A bid that is queued but not yet consumed was accepted in time: it restarts the 30 days.
      if (incomingBids.size(context) > 0) return next();
      outcome.set(context, "unsold");
      return drain("unsold", nextSeq);
    }
    return next();
  }
}

function drain(reason: "ended" | "unsold", nextSeq: number): StepDecision {
  return goToMany(StepMovement.of<DrainInput>(DrainBids, { reason, nextSeq }, writeOptions(nextSeq)));
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Record every remaining accepted bid, then close the lot with its outcome."
class DrainBids implements Step<DrainInput> {
  public readonly inputCodec = drainCodec;
  public getStepType(): string {
    return "DrainBids";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5 } };
  }
  public waitFor(_context: Context, _input: DrainInput): Wait {
    return Wait.until(incomingBids.atMost(MAX_BATCH));
  }
  public execute(context: Context, input: DrainInput): StepDecision {
    const pending = incomingBids.results(context);
    const nextSeq = recordBids(context, input.nextSeq, pending);
    if (input.reason === "unsold" && pending.length > 0) {
      // A bid was accepted just before the lot lapsed. It counts: the lot stays open and the 30 days restart.
      outcome.set(context, "open");
      return goToMany(StepMovement.of<CursorInput>(RecordBids, { nextSeq }, writeOptions(nextSeq)));
    }
    return forceCompleteIfChannelsEmpty(
      outcome.get(context) ?? input.reason,
      StepMovement.of<DrainInput>(DrainBids, { reason: input.reason, nextSeq }, writeOptions(nextSeq)),
      incomingBids,
    );
  }
}

// ---- Flow ------------------------------------------------------------------

export class AuctionLotFlow implements Flow<LotInput> {
  private readonly openLot = new OpenLot();
  private readonly recordBidsStep = new RecordBids();
  private readonly drainBidsStep = new DrainBids();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }

  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.openLot).otherSteps(this.recordBidsStep, this.drainBidsStep);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [outcome, closingNote, recordedBidCount, newestBids, bidChunks],
      channels: [incomingBids, endRequests],
    };
  }

  /** No lock and no transaction: concurrent bids append to the Channel without conflicting. */
  @rpc({})
  public placeBid(context: Context, input: PlaceBidInput): RPCResult<PlaceBidResult> {
    const bidder = typeof input?.bidder === "string" ? input.bidder.trim() : "";
    if (bidder === "") return { output: { accepted: false, reason: "invalid-bidder" } };
    const amount = input.amountUsd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return { output: { accepted: false, reason: "invalid-amount" } };
    }
    if (outcome.get(context) !== "open") return { output: { accepted: false, reason: "lot-not-open" } };
    incomingBids.publish(context, { bidder, amountUsd: amount, acceptedAtMs: Date.now() });
    return { output: { accepted: true } };
  }

  @rpc({ lockAttributes: [outcome.lock(), closingNote.lock()] })
  public endAuction(context: Context, input: EndAuctionInput): RPCResult<EndAuctionResult> {
    const current = (outcome.get(context) ?? "open") as LotOutcome;
    if (current !== "open") return { output: { ended: false, outcome: current } };
    outcome.set(context, "ended");
    closingNote.set(context, input?.closingNote ?? "");
    endRequests.publish(context, "end");
    return { output: { ended: true, outcome: "ended" } };
  }

  /** Older page of retained bids, newest first. The caller loads the chunks named by `chunkKeysForPage`. */
  @rpc({})
  public getBidPage(context: Context, input: GetBidPageInput): RPCResult<BidPage> {
    const total = recordedBidCount.get(context) ?? 0;
    const floor = retainedFloor(total);
    const upper = Math.min(input.before, total);
    const lower = Math.max(floor, upper - PAGE_SIZE);
    const bids: Bid[] = [];
    for (let seq = upper - 1; seq >= lower; seq--) {
      const chunk = bidChunks.get(context, chunkKey(Math.floor(seq / CHUNK_SIZE)));
      const bid = chunk?.find((b) => b.seq === seq);
      if (bid !== undefined) bids.push(bid);
    }
    return { output: lower > floor ? { bids, nextBefore: lower } : { bids } };
  }
}

/** Chunk keys the `getBidPage` RPC needs for a given cursor. */
export function chunkKeysForPage(before: number): string[] {
  return chunkKeysCovering(Math.max(0, before - PAGE_SIZE), before);
}

/** Written atomically with the start, so a bid can never see a lot that is not yet open. */
export const initialLotAttributes = (): InitialAttribute<any>[] => [InitialAttribute.of(outcome, "open")];

export const lotState = { outcome, closingNote, recordedBidCount, newestBids, bidChunks };

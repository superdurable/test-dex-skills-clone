import {
  Attribute, AttributeMap, Channel, StepList, StepMovement, Timer, Wait, forceCompleteIfChannelsEmpty,
  goTo, jsonCodec, rpc, stringCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

// ---- Domain types -------------------------------------------------------------------------

export const INACTIVITY_LIMIT_MS = 30 * 24 * 60 * 60_000;
export const RETAINED_BIDS = 2_000;
export const PAGE_SIZE = 50;
/** Archived chunks kept next to the live tail: 40 * 50 = 2,000, so the newest 2,000 bids always survive. */
const ARCHIVED_CHUNKS_KEPT = RETAINED_BIDS / PAGE_SIZE;
const MAX_BIDS_PER_BATCH = 500;

export interface LotInput {
  readonly lotId: string;
}
export interface BidRequest {
  readonly bidder: string;
  /** US dollars. */
  readonly amount: number;
}
export interface StoredBid extends BidRequest {
  /** 0-based position in acceptance order. */
  readonly sequence: number;
}
export type LotEnding =
  | { readonly kind: "closed-by-seller"; readonly note: string }
  | { readonly kind: "unsold"; readonly note: string };

export type PlaceBidResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string };
export type CloseLotResult = { readonly accepted: boolean; readonly reason?: string };

export interface BidPage {
  readonly status: "open" | "ended";
  /** Present once the lot has ended. */
  readonly ending?: LotEnding;
  /** Every bid ever recorded, including bids that are no longer retained. */
  readonly totalBidsAccepted: number;
  /** Newest first, at most 50. */
  readonly bids: readonly StoredBid[];
  /** Pass back to read the next older page; absent when there is nothing older retained. */
  readonly nextPageToken?: string;
}

/** Validates a bid; returns the refusal reason, or undefined when the bid is valid. */
export function validateBid(bid: unknown): string | undefined {
  const candidate = bid as Partial<BidRequest> | null | undefined;
  if (typeof candidate?.bidder !== "string" || candidate.bidder.trim() === "") {
    return "A bid needs a bidder.";
  }
  if (typeof candidate.amount !== "number" || !Number.isFinite(candidate.amount) || candidate.amount <= 0) {
    return "A bid amount must be a positive number of US dollars.";
  }
  return undefined;
}

const lotInputCodec = jsonCodec<LotInput>({
  typeName: "LotInput",
  decode: (value) => ({ lotId: String((value as LotInput).lotId) }),
});
const bidCodec = jsonCodec<BidRequest>({
  typeName: "BidRequest",
  decode: (value) => {
    const bid = value as BidRequest;
    return { bidder: String(bid.bidder), amount: Number(bid.amount) };
  },
});
const closeRequestCodec = jsonCodec<{ readonly note: string }>({
  typeName: "CloseRequest",
  decode: (value) => ({ note: String((value as { note: string }).note ?? "") }),
});
const endingCodec = jsonCodec<LotEnding>({
  typeName: "LotEnding",
  decode: (value) => value as LotEnding,
});
interface Ledger {
  readonly nextSequence: number;
  /** Bids not yet archived; the first one has sequence floor(nextSequence / 50) * 50. */
  readonly tail: readonly StoredBid[];
}
const ledgerCodec = jsonCodec<Ledger>({ typeName: "BidLedger", decode: (value) => value as Ledger });
const chunkCodec = jsonCodec<readonly StoredBid[]>({
  typeName: "BidChunk",
  decode: (value) => value as readonly StoredBid[],
});
interface ActivityInput {
  /** Set once the lot is ending; the Step then only drains the remaining bids. */
  readonly ending?: LotEnding;
}
const activityInputCodec = jsonCodec<ActivityInput>({
  typeName: "ActivityInput",
  decode: (value) => value as ActivityInput,
});
const endingInputCodec = jsonCodec<LotEnding>({ typeName: "LotEnding", decode: (value) => value as LotEnding });

// ---- Durable state ------------------------------------------------------------------------

/** Accepted bids, FIFO. Only AwaitActivity consumes it. */
const bids = new Channel("bids", bidCodec);
const closeRequests = new Channel("close-requests", closeRequestCodec);
/** Written by closeLot so that new bids are refused at once; the Step never writes it. */
const closeRequested = new Attribute("close-requested", stringCodec);
/** Written only by AwaitActivity / FinishLot (single writer, so no lock is needed). */
const ledger = new Attribute("bid-ledger", ledgerCodec);
const lotEnding = new Attribute("lot-ending", endingCodec);
/** Immutable archived chunks of 50 bids, keyed by zero-padded chunk index. */
const bidChunks = new AttributeMap("bid-chunks", chunkCodec);

const chunkKey = (index: number): string => String(index).padStart(10, "0");

// ---- Steps --------------------------------------------------------------------------------

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Records accepted bids in order and restarts the 30-day inactivity timer on every pass."
class AwaitActivity implements Step<ActivityInput> {
  public readonly inputCodec = activityInputCodec;

  public getStepType(): string {
    return "AwaitActivity";
  }

  public waitFor(_context: Context, input: ActivityInput): Wait {
    if (input.ending !== undefined) {
      // Draining after the lot ended: only bids that are still queued matter.
      return Wait.until(bids.range(1, MAX_BIDS_PER_BATCH));
    }
    // Bids are declared first: when several are ready at once, bids win and are recorded first.
    // A fresh execution registers a fresh Timer, so every pass restarts the 30 days.
    return Wait.anyOf(
      bids.range(1, MAX_BIDS_PER_BATCH),
      closeRequests.forOne(),
      Timer.byDuration(INACTIVITY_LIMIT_MS, "inactivity"),
    );
  }

  public execute(context: Context, input: ActivityInput): StepDecision {
    const accepted = bids.results(context);
    if (accepted.length > 0) {
      recordBids(context, accepted);
    }
    if (input.ending !== undefined) {
      return goTo(FinishLot, input.ending);
    }
    if (accepted.length === 0) {
      const [request] = closeRequests.results(context);
      if (request !== undefined) {
        return goTo(FinishLot, { kind: "closed-by-seller", note: request.note });
      }
      if (context.hasTimerFired()) {
        return goTo(FinishLot, { kind: "unsold", note: "No bids for 30 days." });
      }
    }
    return goTo(AwaitActivity, {});
  }
}

function recordBids(context: Context, accepted: readonly BidRequest[]): void {
  let state: Ledger = ledger.get(context) ?? { nextSequence: 0, tail: [] };
  let nextSequence = state.nextSequence;
  const tail = [...state.tail];
  for (const bid of accepted) {
    tail.push({ sequence: nextSequence, bidder: bid.bidder, amount: bid.amount });
    nextSequence += 1;
    if (tail.length === PAGE_SIZE) {
      const chunkIndex = tail[0]!.sequence / PAGE_SIZE;
      bidChunks.set(context, chunkKey(chunkIndex), [...tail]);
      tail.length = 0;
      const expired = chunkIndex - ARCHIVED_CHUNKS_KEPT;
      if (expired >= 0) {
        bidChunks.delete(context, chunkKey(expired));
      }
    }
  }
  state = { nextSequence, tail };
  ledger.set(context, state);
}

// dex:group group-id:ending group-label:"Ending"
// dex:explanation text:"Marks the lot ended and completes only when no accepted bid is still queued."
class FinishLot implements Step<LotEnding> {
  public readonly inputCodec = endingInputCodec;

  public getStepType(): string {
    return "FinishLot";
  }

  public execute(context: Context, ending: LotEnding): StepDecision {
    lotEnding.set(context, ending);
    // A bid accepted just before the end is still queued: go back and record it, never drop it.
    return forceCompleteIfChannelsEmpty(ending, StepMovement.of(AwaitActivity, { ending }), bids);
  }
}

// ---- Flow ---------------------------------------------------------------------------------

export class AuctionLotFlow implements Flow<LotInput> {
  private readonly awaitActivity = new AwaitActivity();
  private readonly finishLot = new FinishLot();
  private readonly startLot = new StartLot();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }

  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.startLot).otherSteps(this.awaitActivity, this.finishLot);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [closeRequested, ledger, lotEnding, bidChunks],
      channels: [bids, closeRequests],
    };
  }

  /** Publishes only; no lock, so simultaneous bids never conflict. */
  @rpc({ inputCodec: bidCodec })
  public placeBid(context: Context, bid: BidRequest): RPCResult<PlaceBidResult> {
    const invalid = validateBid(bid);
    if (invalid !== undefined) {
      return { output: { accepted: false, reason: invalid } };
    }
    if (closeRequested.get(context) !== undefined) {
      return { output: { accepted: false, reason: "The auction has been closed by the seller." } };
    }
    bids.publish(context, { bidder: bid.bidder.trim(), amount: bid.amount });
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: closeRequestCodec })
  public closeLot(context: Context, request: { readonly note: string }): RPCResult<CloseLotResult> {
    if (closeRequested.get(context) !== undefined) {
      return { output: { accepted: false, reason: "The auction is already closing." } };
    }
    closeRequested.set(context, "requested");
    closeRequests.publish(context, { note: request.note });
    return { output: { accepted: true } };
  }

  /** Query-only snapshot; also works on the retained closed run. Token = exclusive upper sequence bound. */
  @rpc({ inputCodec: stringCodec, loadAttributeMaps: [bidChunks] })
  public getBidPage(context: Context, pageToken: string): RPCResult<BidPage> {
    const state = ledger.get(context) ?? { nextSequence: 0, tail: [] };
    const ending = lotEnding.get(context);
    const parsed = pageToken === "" ? state.nextSequence : Number(pageToken);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new RangeError(`invalid page token: ${pageToken}`);
    }
    const before = Math.min(parsed, state.nextSequence);
    const tailStart = state.nextSequence - state.tail.length;
    const loaded = new Map<number, readonly StoredBid[]>();
    const find = (sequence: number): StoredBid | undefined => {
      if (sequence >= tailStart) {
        return state.tail[sequence - tailStart];
      }
      const index = Math.floor(sequence / PAGE_SIZE);
      let chunk = loaded.get(index);
      if (chunk === undefined) {
        chunk = bidChunks.get(context, chunkKey(index));
        if (chunk === undefined) {
          return undefined;
        }
        loaded.set(index, chunk);
      }
      return chunk[sequence % PAGE_SIZE];
    };
    const page: StoredBid[] = [];
    for (let sequence = before - 1; sequence >= 0 && page.length < PAGE_SIZE; sequence--) {
      const bid = find(sequence);
      if (bid === undefined) {
        break; // dropped: older than the retained window
      }
      page.push(bid);
    }
    const oldest = page.length > 0 ? page[page.length - 1]!.sequence : before;
    const hasOlder = oldest > 0 && find(oldest - 1) !== undefined;
    return {
      output: {
        status: ending === undefined ? "open" : "ended",
        ending,
        totalBidsAccepted: state.nextSequence,
        bids: page,
        nextPageToken: hasOlder ? String(oldest) : undefined,
      },
    };
  }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Opens the lot for bidding."
class StartLot implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;

  public getStepType(): string {
    return "StartLot";
  }

  public execute(_context: Context, _lot: LotInput): StepDecision {
    return goTo(AwaitActivity, {});
  }
}

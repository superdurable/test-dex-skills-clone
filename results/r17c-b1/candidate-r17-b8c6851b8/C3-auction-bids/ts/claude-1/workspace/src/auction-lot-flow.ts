import {
  Attribute, AttributeMap, Channel, StepList, Timer, Wait, goTo, jsonCodec, stringCodec, int64Codec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";

/** Bids per stored chunk, and per page shown to readers. */
export const PAGE_SIZE = 50;
/** Only the most recent bids are kept; whole chunks older than this are dropped. */
export const RETAIN_BIDS = 2000;
export const IDLE_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;

export type LotStatus = "open" | "ended" | "unsold";

export interface LotInput {
  readonly lotId: string;
  readonly title: string;
}

export interface Bid {
  readonly seq: number; // 0-based position in acceptance order
  readonly bidder: string;
  readonly amount: number; // US dollars
  readonly acceptedAt: number; // epoch ms
}

/** Commands share one Channel so bids and the seller's end keep a single total order. */
export type Command =
  | { readonly kind: "bid"; readonly bidder: string; readonly amount: number; readonly at: number }
  | { readonly kind: "end"; readonly note: string; readonly at: number };

export interface BidResult {
  readonly accepted: boolean;
  readonly reason?: string;
}
export interface EndResult {
  readonly ended: boolean;
  readonly reason?: string;
}

const lotInputCodec = jsonCodec<LotInput>({
  typeName: "LotInput",
  decode: (v) => {
    const c = v as Partial<LotInput>;
    if (typeof c.lotId !== "string" || typeof c.title !== "string") throw new TypeError("invalid LotInput");
    return { lotId: c.lotId, title: c.title };
  },
});
const commandCodec = jsonCodec<Command>();
const bidInputCodec = jsonCodec<{ bidder?: unknown; amount?: unknown }>();
const bidResultCodec = jsonCodec<BidResult>();
const endInputCodec = jsonCodec<{ note?: unknown }>();
const endResultCodec = jsonCodec<EndResult>();

export const lotStatus = new Attribute("lot-status", stringCodec);
export const closingNote = new Attribute("closing-note", stringCodec);
export const endedAt = new Attribute("ended-at", int64Codec);
export const lotTitle = new Attribute("lot-title", stringCodec);
/** Number of bids ever accepted and recorded; the next bid's seq. */
export const bidCount = new Attribute("bid-count", int64Codec);
/** Chunk i holds bids with seq in [i*PAGE_SIZE, (i+1)*PAGE_SIZE). */
export const bidChunks = new AttributeMap("bid-chunks", jsonCodec<Bid[]>());
export const commands = new Channel("commands", commandCodec);

const chunkKey = (index: number): string => String(index);

class CollectBids implements Step<LotInput> {
  public readonly inputCodec = lotInputCodec;
  public getStepType(): string {
    return "CollectBids";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [bidChunks], executeLoadChannels: [commands] };
  }

  public waitFor(context: Context, _lot: LotInput): Wait {
    // New bids restart the 30 days: each loop builds a fresh Timer. Once ended, no Timer.
    if ((lotStatus.get(context) ?? "open") !== "open") return Wait.until(commands.atLeast(1));
    return Wait.anyOf(commands.atLeast(1, "commands"), Timer.byDuration(IDLE_TIMEOUT_MS, "idle-30-days"));
  }

  public execute(context: Context, lot: LotInput): StepDecision {
    const batch = commands.results(context);
    if (batch.length === 0) {
      // Timer won. A bid accepted at the last moment is still pending: let the next loop take it.
      if (commands.size(context) > 0) return goTo(CollectBids, lot);
      if ((lotStatus.get(context) ?? "open") === "open") {
        lotStatus.set(context, "unsold");
        endedAt.set(context, BigInt(Date.now()));
      }
      return goTo(CollectBids, lot);
    }
    let next = Number(bidCount.get(context) ?? 0n);
    const chunks = new Map<number, Bid[]>();
    const chunkFor = (index: number): Bid[] => {
      let chunk = chunks.get(index);
      if (!chunk) {
        chunk = [...(bidChunks.get(context, chunkKey(index)) ?? [])];
        chunks.set(index, chunk);
      }
      return chunk;
    };
    for (const command of batch) {
      if (command.kind === "end") {
        if ((lotStatus.get(context) ?? "open") === "open") {
          lotStatus.set(context, "ended");
          closingNote.set(context, command.note);
          endedAt.set(context, BigInt(command.at));
        }
        continue;
      }
      // Every accepted bid is recorded, in channel (acceptance) order, even one racing the end.
      chunkFor(Math.floor(next / PAGE_SIZE)).push({ seq: next, bidder: command.bidder, amount: command.amount, acceptedAt: command.at });
      next++;
    }
    for (const [index, chunk] of chunks) bidChunks.set(context, chunkKey(index), chunk);
    bidCount.set(context, BigInt(next));
    // Drop whole chunks that lie entirely older than the newest RETAIN_BIDS bids.
    const firstKept = Math.floor(Math.max(0, next - RETAIN_BIDS) / PAGE_SIZE);
    for (const key of bidChunks.getAllInstanceKeys(context)) {
      if (Number(key) < firstKept) bidChunks.delete(context, key);
    }
    return goTo(CollectBids, lot);
  }
}

export class AuctionLotFlow implements Flow<LotInput> {
  private readonly collectBids = new CollectBids();

  public getFlowType(): string {
    return "AuctionLotFlow";
  }
  public getSteps(): StepList<LotInput> {
    return StepList.startStep(this.collectBids);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [lotStatus, closingNote, endedAt, lotTitle, bidCount, bidChunks],
      channels: [commands],
    };
  }

  /** No lock: concurrent bids only append to the Channel, so none is refused for contention. */
  @rpc({ inputCodec: bidInputCodec, outputCodec: bidResultCodec })
  public placeBid(context: Context, input: { bidder?: unknown; amount?: unknown }): RPCResult<BidResult> {
    const bidder = typeof input?.bidder === "string" ? input.bidder.trim() : "";
    if (bidder === "") return { output: { accepted: false, reason: "A bid needs a bidder." } };
    const amount = input.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return { output: { accepted: false, reason: "The bid amount must be a positive number of US dollars." } };
    }
    const status = lotStatus.get(context) ?? "open";
    if (status !== "open") {
      return { output: { accepted: false, reason: status === "unsold" ? "The lot ended unsold." : "The auction has ended." } };
    }
    commands.publish(context, { kind: "bid", bidder, amount, at: Date.now() });
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: endInputCodec, outputCodec: endResultCodec })
  public endAuction(context: Context, input: { note?: unknown }): RPCResult<EndResult> {
    const status = lotStatus.get(context) ?? "open";
    if (status !== "open") return { output: { ended: false, reason: `The lot already ended (${status}).` } };
    const note = typeof input?.note === "string" ? input.note : "";
    commands.publish(context, { kind: "end", note, at: Date.now() });
    return { output: { ended: true } };
  }
}

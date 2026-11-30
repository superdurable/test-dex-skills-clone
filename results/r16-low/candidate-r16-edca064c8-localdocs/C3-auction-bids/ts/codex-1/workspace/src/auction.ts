import {
  Attribute, AttributeMap, Channel, StepList, StepMovement, Timer, Wait, doubleCodec,
  forceComplete, goToMany, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";

export const INACTIVITY_MS = 30 * 24 * 60 * 60 * 1000;
export const RETAINED_BIDS = 2_000;
export const PAGE_SIZE = 50;
const BATCH_SIZE = 50;

export interface BidInput {
  bidder: string;
  amount: number;
}

export interface Bid extends BidInput {
  sequence: number;
  acceptedAt: number;
}

type StoredBid = Bid & { requestId: string };
type BidCommand = BidInput & { kind: "bid"; requestId: string };
type CloseCommand = { kind: "close"; requestId: string; note: string };
export type Command = BidCommand | CloseCommand;

export type Ending =
  | { kind: "seller"; endedAt: number; note: string }
  | { kind: "inactivity"; endedAt: number; unsold: true };

export interface AuctionState {
  totalBids: number;
  idleDeadline: number;
  ending?: Ending;
  closeRequestId?: string;
}

export type Submission = { queued: true } | { queued: false; reason: string };
export const state = new Attribute("auction-state", jsonCodec<AuctionState>());
export const bidLog = new AttributeMap("bid-log", jsonCodec<StoredBid>());
export const receipts = new AttributeMap("bid-receipts", doubleCodec).plaintext();
const commands = new Channel("auction-commands", jsonCodec<Command>());

export function bidSlot(sequence: number): string {
  return String((sequence - 1) % RETAINED_BIDS);
}

export function validateBid(bidder: unknown, amount: unknown): string | undefined {
  if (typeof bidder !== "string" || bidder.trim() === "") return "A bidder is required.";
  if (Buffer.byteLength(bidder) > 1024) return "Bidder identifiers can be up to 1,024 bytes.";
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return "The USD amount must be a finite positive number.";
  }
}

export function validateNote(note: unknown): string | undefined {
  if (typeof note !== "string" || note.trim() === "") return "A closing note is required.";
  if (Buffer.byteLength(note) > 8192) return "Closing notes can be up to 8,192 bytes.";
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Process bids and seller requests in order, or close the lot when its inactivity deadline passes."
class RunAuction implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "RunAuction";
  }

  public waitFor(context: Context): Wait {
    const remainingMs = currentState(context).idleDeadline - Date.now();
    const delayMs = Math.ceil(Math.max(0, remainingMs) / 1000) * 1000;
    return Wait.anyOf(commands.range(1, BATCH_SIZE), Timer.byDuration(delayMs, "inactivity"));
  }

  public execute(context: Context, _input: void): StepDecision {
    const auction = { ...currentState(context) };
    // A retried Execute has the same admission time and sees the same batch.
    const acceptedAt = context.firstAttemptAt.getTime();
    if (acceptedAt >= auction.idleDeadline) {
      auction.ending = { kind: "inactivity", endedAt: auction.idleDeadline, unsold: true };
      state.set(context, auction);
      return forceComplete(auction.ending);
    }

    for (const command of commands.results(context)) {
      if (command.kind === "close") {
        auction.ending = { kind: "seller", endedAt: acceptedAt, note: command.note };
        auction.closeRequestId = command.requestId;
        state.set(context, auction);
        return forceComplete(auction.ending);
      }

      const sequence = ++auction.totalBids;
      const slot = bidSlot(sequence);
      if (sequence > RETAINED_BIDS) {
        const evicted = bidLog.get(context, slot);
        receipts.delete(context, evicted.requestId);
      }
      bidLog.set(context, slot, {
        bidder: command.bidder, amount: command.amount, sequence, acceptedAt,
        requestId: command.requestId,
      });
      receipts.set(context, command.requestId, sequence);
      auction.idleDeadline = acceptedAt + INACTIVITY_MS;
    }

    state.set(context, auction);
    const slotsToReplace = [];
    for (let offset = 1; offset <= BATCH_SIZE; offset++) {
      const sequence = auction.totalBids + offset;
      if (sequence > RETAINED_BIDS) slotsToReplace.push(bidLog.load(bidSlot(sequence)));
    }
    return goToMany(StepMovement.of(RunAuction, undefined, {
      executeLoadAttributeMapInstances: slotsToReplace,
    }));
  }
}

function currentState(context: Context): AuctionState {
  return state.get(context) ?? {
    totalBids: 0,
    idleDeadline: context.flowStartedAt.getTime() + INACTIVITY_MS,
  };
}

export class AuctionFlow implements Flow<void> {
  private readonly runAuction = new RunAuction();

  public getFlowType(): string {
    return "Auction";
  }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.runAuction);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [state, bidLog, receipts], channels: [commands] };
  }

  @rpc({ isTransactional: true })
  public submit(context: Context, command: Command): RPCResult<Submission> {
    const reason = command.kind === "bid"
      ? validateBid(command.bidder, command.amount)
      : validateNote(command.note);
    if (reason) return { output: { queued: false, reason } };
    const auction = currentState(context);
    if (auction.ending) {
      return { output: { queued: false, reason: "The auction has ended." } };
    }
    if (!receipts.get(context, command.requestId)) {
      receipts.set(context, command.requestId, -1);
      commands.publish(context, command);
    }
    return { output: { queued: true } };
  }
}

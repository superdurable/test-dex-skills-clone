import {
  Attribute,
  ExecuteFailure,
  forceFail,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  StepList,
  StepMovement,
  Timer,
  voidCodec,
  Wait,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { FulfilmentService } from "./fulfilment.js";
import type { OrderArchive } from "./order-archive.js";

export const REPLY_WINDOW_MS = 48 * 60 * 60 * 1_000;

export interface Placement {
  purchase_order_number: string;
  placed_at_ms: number;
  deadline_at_ms: number;
}

export type OrderAction =
  | { kind: "confirm" | "decline"; note: string }
  | { kind: "cancel" };

export function supplierReply(kind: "confirm" | "decline", note: unknown): OrderAction {
  if (typeof note !== "string" || !note.trim() || note.trim().length > 500) {
    throw new TypeError("note must contain 1 to 500 characters");
  }
  return { kind, note: note.trim() };
}

export type Outcome =
  | { status: "confirmed" | "declined"; decided_at_ms: number; note: string }
  | { status: "cancelled"; decided_at_ms: number; reason: "deadline" | "buyer" };

export type Handoff =
  | { status: "pending" }
  | { status: "handed_off"; fulfilment_number: string }
  | { status: "unverified" };

export type ActionResult = {
  accepted: boolean;
  status: Outcome["status"];
};

export type AdmittedAction = {
  winner: number | null;
  status: Outcome["status"];
};

const actionsCodec = jsonCodec<OrderAction[]>({
  typeName: "SimultaneousOrderActions",
  decode: (value) => {
    if (!Array.isArray(value) || value.length === 0 || value.length > 3) {
      throw new TypeError("Expected one to three simultaneous order actions");
    }
    return value.map((action: { kind?: unknown; note?: unknown } | null) => {
      if (action?.kind === "cancel") return { kind: "cancel" };
      if (action?.kind === "confirm" || action?.kind === "decline") {
        return supplierReply(action.kind, action.note);
      }
      throw new TypeError("Invalid purchase order action");
    });
  },
});

export const placement = new Attribute("placement", jsonCodec<Placement>());
export const decision = new Attribute("decision", jsonCodec<Outcome>()).writesRequireLock();
export const handoff = new Attribute("fulfilment", jsonCodec<Handoff>());

function expiredOutcome(deadline: number): Outcome {
  return { status: "cancelled", reason: "deadline", decided_at_ms: deadline };
}

// dex:group group-id:reply group-label:"Supplier reply"
// dex:explanation text:"Cancel the waiting order when its reply deadline expires."
class AwaitSupplierReply implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "AwaitSupplierReply";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [decision.lock()] };
  }

  waitFor(context: Context): Wait {
    const remaining = placement.get(context).deadline_at_ms - Date.now();
    if (remaining <= 0) return Wait.skipImmediately();
    return Wait.until(Timer.byDuration(Math.ceil(remaining / 1_000) * 1_000, "reply-deadline"));
  }

  execute(context: Context, _input: void): StepDecision {
    const outcome = expiredOutcome(placement.get(context).deadline_at_ms);
    decision.set(context, outcome);
    return goTo(ArchiveOrder, undefined);
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Hand off the confirmed order and record the fulfilment number."
class HandOffConfirmedOrder implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly fulfilment: FulfilmentService) {}

  getStepType(): string {
    return "HandOffConfirmedOrder";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 12_000,
      executeDurability: "sync",
      // The service does not guarantee deduplication after an ambiguous POST.
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(RecordUnverifiedHandoff),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const number = await this.fulfilment.handOff(
      placement.get(context).purchase_order_number,
      context.cancellationSignal,
    );
    handoff.set(context, { status: "handed_off", fulfilment_number: number });
    return goTo(ArchiveOrder, undefined);
  }
}

// dex:group group-id:fulfilment group-label:"Fulfilment"
// dex:explanation text:"Record that the fulfilment handoff could not be verified."
class RecordUnverifiedHandoff implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "RecordUnverifiedHandoff";
  }

  execute(context: Context): StepDecision {
    handoff.set(context, { status: "unverified" });
    return goTo(ArchiveOrder, undefined);
  }
}

// dex:group group-id:close group-label:"Close order"
// dex:explanation text:"Archive the outcome for future reads and close the purchase order."
class ArchiveOrder implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly archive: OrderArchive) {}

  getStepType(): string {
    return "ArchiveOrder";
  }

  execute(context: Context): StepDecision {
    const order = placement.get(context);
    const outcome = decision.get(context);
    const fulfilment = handoff.get(context);
    this.archive.record({ ...order, ...outcome, ...(fulfilment && { fulfilment }) });
    if (fulfilment?.status === "unverified") {
      return forceFail("Could not verify the fulfilment handoff");
    }
    return gracefulComplete(outcome);
  }
}

export class PurchaseOrderFlow implements Flow<void> {
  private readonly awaitSupplierReply = new AwaitSupplierReply();
  private readonly handOffConfirmedOrder: HandOffConfirmedOrder;
  private readonly recordUnverifiedHandoff = new RecordUnverifiedHandoff();
  private readonly archiveOrder: ArchiveOrder;

  constructor(fulfilment: FulfilmentService, archive: OrderArchive) {
    this.handOffConfirmedOrder = new HandOffConfirmedOrder(fulfilment);
    this.archiveOrder = new ArchiveOrder(archive);
  }

  getFlowType(): string {
    return "PurchaseOrderFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.awaitSupplierReply).otherSteps(
      this.handOffConfirmedOrder,
      this.recordUnverifiedHandoff,
      this.archiveOrder,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [placement, decision, handoff] };
  }

  @rpc({
    inputCodec: actionsCodec,
    outputCodec: jsonCodec<AdmittedAction>(),
    lockAttributes: [decision.lock()],
  })
  submitActions(context: Context, actions: OrderAction[]): RPCResult<AdmittedAction> {
    const current = decision.get(context);
    if (current) return { output: { winner: null, status: current.status } };

    const now = Date.now();
    const deadline = placement.get(context).deadline_at_ms;
    if (now >= deadline) {
      decision.set(context, expiredOutcome(deadline));
      return {
        output: { winner: null, status: "cancelled" },
        cancelingSteps: [AwaitSupplierReply],
        nextSteps: [StepMovement.of(ArchiveOrder, undefined)],
      };
    }

    // Preserve arrival order for buyer cancellation. Two supplier replies in
    // the same batch have equal arrival times, so confirmation wins that tie.
    const first = actions[0]!;
    const confirmation = actions.findIndex((action) => action.kind === "confirm");
    const winner = first.kind === "decline" && confirmation !== -1 ? confirmation : 0;
    const action = actions[winner]!;

    if (action.kind === "confirm") {
      decision.set(context, { status: "confirmed", note: action.note, decided_at_ms: now });
      return {
        output: { winner, status: "confirmed" },
        cancelingSteps: [AwaitSupplierReply],
        nextSteps: [StepMovement.of(HandOffConfirmedOrder, undefined)],
      };
    }

    const outcome: Outcome = action.kind === "decline"
      ? { status: "declined", note: action.note, decided_at_ms: now }
      : { status: "cancelled", reason: "buyer", decided_at_ms: now };
    decision.set(context, outcome);
    return {
      output: { winner, status: outcome.status },
      cancelingSteps: [AwaitSupplierReply],
      nextSteps: [StepMovement.of(ArchiveOrder, undefined)],
    };
  }
}

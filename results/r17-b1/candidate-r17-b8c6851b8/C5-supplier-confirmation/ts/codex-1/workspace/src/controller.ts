import {
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  InitialAttribute,
  IdReusePolicy,
  type Client,
} from "@superdurable/dex";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { OrderArchive } from "./order-archive.js";
import {
  decision,
  handoff,
  placement,
  REPLY_WINDOW_MS,
  type ActionResult,
  type AdmittedAction,
  type Handoff,
  type OrderAction,
  type Outcome,
  type Placement,
  type PurchaseOrderFlow,
} from "./purchase-order.js";

export type OrderState = Placement & (
  | { status: "waiting" }
  | (Outcome & { fulfilment?: Handoff })
);

interface Submission {
  action: OrderAction;
  resolve: (result: ActionResult) => void;
  reject: (error: unknown) => void;
}

interface Batch {
  tick: number;
  submissions: Submission[];
}

function flowId(orderNumber: string): string {
  return `purchase-order-${createHash("sha256").update(orderNumber, "utf16le").digest("hex")}`;
}

export class PurchaseOrderController {
  private readonly batches = new Map<string, Batch[]>();

  constructor(
    private readonly client: Client,
    private readonly flow: PurchaseOrderFlow,
    private readonly archive: OrderArchive,
  ) {}

  async place(orderNumber: string): Promise<{ purchase_order_number: string }> {
    if (this.archive.read(orderNumber)) return { purchase_order_number: orderNumber };
    const id = flowId(orderNumber);
    const placedAt = Date.now();
    await this.client.startFlow(this.flow, id, undefined, {
      requestId: `place-${id}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [InitialAttribute.of(placement, {
        purchase_order_number: orderNumber,
        placed_at_ms: placedAt,
        deadline_at_ms: placedAt + REPLY_WINDOW_MS,
      })],
    });
    return { purchase_order_number: orderNumber };
  }

  async read(orderNumber: string): Promise<OrderState> {
    const archived = this.archive.read(orderNumber);
    if (archived) return archived;
    const [order, result, fulfilment] = await this.client.getAttributes(
      flowId(orderNumber), placement, decision, handoff,
    );
    if (!order) throw new Error("Purchase order Flow has no placement");
    if (!result) return { ...order, status: "waiting" };
    if (result.status === "confirmed") {
      return { ...order, ...result, fulfilment: fulfilment ?? { status: "pending" } };
    }
    return { ...order, ...result };
  }

  act(orderNumber: string, action: OrderAction): Promise<ActionResult> {
    const tick = Math.floor(performance.now());
    return new Promise((resolve, reject) => {
      const submission = { action, resolve, reject };
      const queue = this.batches.get(orderNumber);
      if (!queue) {
        const first = [{ tick, submissions: [submission] }];
        this.batches.set(orderNumber, first);
        this.dispatch(orderNumber, first).catch(reject);
        return;
      }
      const latest = queue.at(-1);
      if (latest?.tick === tick) {
        latest.submissions.push(submission);
      } else {
        queue.push({ tick, submissions: [submission] });
      }
    });
  }

  private async dispatch(orderNumber: string, queue: Batch[]): Promise<void> {
    // Let the intake tick close before sending its actions in one durable RPC.
    while (queue.length) {
      const batch = queue[0]!;
      if (Math.floor(performance.now()) === batch.tick) await delay(1);
      queue.shift();
      const firstByKind = new Map<OrderAction["kind"], Submission>();
      for (const submission of batch.submissions) {
        if (!firstByKind.has(submission.action.kind)) {
          firstByKind.set(submission.action.kind, submission);
        }
      }
      const candidates = [...firstByKind.values()];
      try {
        const result = await this.submit(orderNumber, candidates.map(({ action }) => action));
        const winner = result.winner === null ? undefined : candidates[result.winner];
        for (const submission of batch.submissions) {
          submission.resolve({ accepted: submission === winner, status: result.status });
        }
      } catch (error) {
        for (const submission of batch.submissions) submission.reject(error);
      }
    }
    this.batches.delete(orderNumber);
  }

  private async submit(orderNumber: string, actions: OrderAction[]): Promise<AdmittedAction> {
    const archived = this.archive.read(orderNumber);
    if (archived) return { winner: null, status: archived.status };
    try {
      return await this.client.invokeRPC(this.flow.submitActions, flowId(orderNumber), actions);
    } catch (error) {
      if (!(error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError)) {
        throw error;
      }
      const order = await this.read(orderNumber);
      if (order.status === "waiting") throw error;
      return { winner: null, status: order.status };
    }
  }
}

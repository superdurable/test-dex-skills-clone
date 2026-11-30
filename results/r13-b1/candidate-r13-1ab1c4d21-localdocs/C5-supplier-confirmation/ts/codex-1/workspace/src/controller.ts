import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import { OutcomeArchive } from "./archive.js";
import { orderState, type OrderAction, type OrderState } from "./order.js";
import {
  PurchaseOrderFlow, RESPONSE_WINDOW_MS, fulfilmentNumber, orderNumber, orderOutcome, responseDeadline,
} from "./purchase-order-flow.js";

export class PurchaseOrderController {
  constructor(
    private readonly client: Client,
    private readonly flow: PurchaseOrderFlow,
    private readonly archive: OutcomeArchive,
  ) {}

  async start(number: string): Promise<OrderState> {
    const archived = this.archive.read(number);
    if (archived) return archived;

    const flowId = this.flowId(number);
    await this.client.startFlow(this.flow, flowId, undefined, {
      attributes: [
        InitialAttribute.of(orderNumber, number),
        InitialAttribute.of(responseDeadline, Date.now() + RESPONSE_WINDOW_MS),
      ],
      idReusePolicy: IdReusePolicy.DISALLOW,
      requestId: `place:${flowId}`,
      ignoreAlreadyStarted: true,
    });
    return this.read(number);
  }

  async read(number: string): Promise<OrderState> {
    try {
      const [storedNumber, outcome, receipt] = await this.client.getAttributes(
        this.flowId(number), orderNumber, orderOutcome, fulfilmentNumber,
      );
      if (!storedNumber) throw new Error(`Dex order ${number} is missing its order number`);
      return orderState(storedNumber, outcome, receipt);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
      const archived = this.archive.read(number);
      if (!archived) throw error;
      return archived;
    }
  }

  async act(number: string, action: OrderAction): Promise<{ accepted: boolean; order: OrderState }> {
    const requestId = randomUUID();
    const retryUntil = Date.now() + 2_000;
    while (true) {
      let accepted: boolean;
      try {
        accepted = await this.client.invokeRPCWithOptions(
          this.flow.submitAction, this.flowId(number), action, { requestId },
        );
      } catch (error) {
        if (error instanceof RpcLockConflictError && Date.now() < retryUntil) {
          await delay(5);
          continue;
        }
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
          throw error;
        }
        accepted = false;
      }
      return { accepted, order: await this.read(number) };
    }
  }

  private flowId(number: string): string {
    return `purchase-order-${createHash("sha256").update(number).digest("hex")}`;
  }
}

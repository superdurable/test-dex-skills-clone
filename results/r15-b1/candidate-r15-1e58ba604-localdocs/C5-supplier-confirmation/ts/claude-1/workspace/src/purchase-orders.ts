import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, StepExecutionId, TimerId,
} from "@superdurable/dex";
import {
  PurchaseOrderFlow, statusAttr, noteAttr, decidedByAttr, fulfilmentNumberAttr, fulfilmentStatusAttr,
  type Status, type AnswerResult,
} from "./purchase-order-flow.js";

export interface PurchaseOrderState {
  readonly poNumber: string;
  readonly status: Status;
  readonly final: boolean;
  readonly note?: string;
  readonly decidedBy?: string;
  readonly fulfilmentNumber?: string;
  readonly fulfilmentStatus?: string;
}

/** Application boundary used by the controller: starts, answers, cancels and reads purchase orders. */
export class PurchaseOrders {
  public constructor(private readonly client: Client, private readonly flow: PurchaseOrderFlow) {}

  /** Idempotent: repeating a start for the same PO number attaches to the existing run. */
  public async place(poNumber: string): Promise<"started" | "exists"> {
    try {
      await this.client.startFlow(this.flow, poNumber, { poNumber }, {
        requestId: `place-${poNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(statusAttr, "awaiting")],
      });
      return "started";
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) return "exists";
      throw error;
    }
  }

  public confirm(poNumber: string, note: string) {
    return this.answer(poNumber, (id) => this.client.invokeRPC(this.flow.confirmPurchaseOrder, id, { note }));
  }
  public decline(poNumber: string, note: string) {
    return this.answer(poNumber, (id) => this.client.invokeRPC(this.flow.declinePurchaseOrder, id, { note }));
  }
  public cancel(poNumber: string, note: string) {
    return this.answer(poNumber, (id) => this.client.invokeRPC(this.flow.cancelPurchaseOrder, id, { note }));
  }

  /** Reads committed state without a Worker; also works after the Flow closed. undefined = unknown PO. */
  public async get(poNumber: string): Promise<PurchaseOrderState | undefined> {
    try {
      const [status, note, decidedBy, fulfilmentNumber, fulfilmentStatus] = await this.client.getAttributes(
        poNumber, statusAttr, noteAttr, decidedByAttr, fulfilmentNumberAttr, fulfilmentStatusAttr,
      );
      const s = (status as Status | undefined) ?? "awaiting";
      return { poNumber, status: s, final: s !== "awaiting", note, decidedBy, fulfilmentNumber, fulfilmentStatus };
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw error;
    }
  }

  /** Test/ops helper: fire the 48 hour deadline now. */
  public async expireNow(poNumber: string): Promise<void> {
    await this.client.skipTimer(poNumber, StepExecutionId.of("AwaitSupplierAnswer", 1), TimerId.byConditionId("supplier-deadline"));
  }

  private async answer(
    poNumber: string,
    call: (flowId: string) => Promise<AnswerResult>,
  ): Promise<{ result: AnswerResult } | undefined> {
    try {
      return { result: await call(poNumber) };
    } catch (error) {
      if (error instanceof FlowNotFoundError) return undefined;
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        // Flow already closed (or closing): the outcome is final; report it.
        const state = await this.get(poNumber);
        if (!state) return undefined;
        return { result: { accepted: false, status: state.status } };
      }
      throw error;
    }
  }
}

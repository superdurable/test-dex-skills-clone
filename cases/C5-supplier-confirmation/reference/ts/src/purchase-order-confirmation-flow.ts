/** PurchaseOrderConfirmationFlow: the first of confirm, decline, buyer cancel, or 48 hours decides the order. */

import {
  Channel,
  StepList,
  Timer,
  Wait,
  goTo,
  gracefulComplete,
  rpc,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import type { FakeFulfilmentService } from "./fulfilment-service.js";

export const SUPPLIER_ANSWER_DEADLINE_MS = 48 * 60 * 60 * 1000;

// Declared in business priority: a confirmation wins over a simultaneous decline.
export const supplierConfirmed = new Channel("supplierConfirmed", stringCodec);
export const supplierDeclined = new Channel("supplierDeclined", stringCodec);
export const buyerCancelled = new Channel("buyerCancelled", stringCodec);

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Wait for a supplier answer, a buyer cancel, or the 48-hour deadline."
class AwaitSupplierAnswer implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "AwaitSupplierAnswer";
  }

  public waitFor(_context: Context, _purchaseOrderNumber: string): Wait {
    return Wait.anyOf(
      supplierConfirmed.forOne(),
      supplierDeclined.forOne(),
      buyerCancelled.forOne(),
      Timer.byDuration(SUPPLIER_ANSWER_DEADLINE_MS),
    );
  }

  public execute(context: Context, purchaseOrderNumber: string): StepDecision {
    if (context.hasTimerFired()) {
      return goTo(CancelUnansweredOrder, purchaseOrderNumber);
    }
    if (supplierConfirmed.results(context).length > 0) {
      return goTo(HandToFulfilment, purchaseOrderNumber);
    }
    if (supplierDeclined.results(context).length > 0) {
      return goTo(CloseDeclinedOrder, purchaseOrderNumber);
    }
    return goTo(CancelUnansweredOrder, purchaseOrderNumber);
  }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Hand the confirmed purchase order to fulfilment, once per order."
class HandToFulfilment implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly fulfilment: FakeFulfilmentService) {}

  public getStepType(): string {
    return "HandToFulfilment";
  }

  public execute(context: Context, purchaseOrderNumber: string): StepDecision {
    this.fulfilment.handOff(purchaseOrderNumber, `fulfil-${context.flowId}`);
    return gracefulComplete("confirmed");
  }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Close a purchase order that the supplier declined."
class CloseDeclinedOrder implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "CloseDeclinedOrder";
  }

  public execute(_context: Context, _purchaseOrderNumber: string): StepDecision {
    return gracefulComplete("declined");
  }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Cancel a purchase order that the buyer cancelled or nobody answered in time."
class CancelUnansweredOrder implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "CancelUnansweredOrder";
  }

  public execute(_context: Context, _purchaseOrderNumber: string): StepDecision {
    return gracefulComplete("cancelled");
  }
}

export class PurchaseOrderConfirmationFlow implements Flow<string> {
  private readonly awaitSupplierAnswer = new AwaitSupplierAnswer();
  private readonly handToFulfilment: HandToFulfilment;
  private readonly closeDeclinedOrder = new CloseDeclinedOrder();
  private readonly cancelUnansweredOrder = new CancelUnansweredOrder();

  public constructor(fulfilment: FakeFulfilmentService) {
    this.handToFulfilment = new HandToFulfilment(fulfilment);
  }

  public getFlowType(): string {
    return "PurchaseOrderConfirmationFlow";
  }

  public getSteps(): StepList<string> {
    return StepList.startStep(this.awaitSupplierAnswer).otherSteps(
      this.handToFulfilment,
      this.closeDeclinedOrder,
      this.cancelUnansweredOrder,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { channels: [supplierConfirmed, supplierDeclined, buyerCancelled] };
  }

  /** Records that the supplier confirmed the purchase order. */
  @rpc({ inputCodec: stringCodec })
  public confirmPurchaseOrder(context: Context, note: string): void {
    supplierConfirmed.publish(context, note);
  }

  /** Records that the supplier declined the purchase order. */
  @rpc({ inputCodec: stringCodec })
  public declinePurchaseOrder(context: Context, note: string): void {
    supplierDeclined.publish(context, note);
  }

  /** Records that the buyer cancelled the purchase order. */
  @rpc({ inputCodec: stringCodec })
  public cancelPurchaseOrder(context: Context, reason: string): void {
    buyerCancelled.publish(context, reason);
  }
}

package example.purchaseorders;

import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;

/** The first of confirm, decline, buyer cancel, or 48 hours decides the purchase order. */
public class PurchaseOrderConfirmationFlow implements Flow<String> {
    public static final Duration SUPPLIER_ANSWER_DEADLINE = Duration.ofHours(48);

    // Declared in business priority: a confirmation wins over a simultaneous decline.
    public static final Channel<String> supplierConfirmed =
            Channel.define("supplierConfirmed", String.class);
    public static final Channel<String> supplierDeclined =
            Channel.define("supplierDeclined", String.class);
    public static final Channel<String> buyerCancelled =
            Channel.define("buyerCancelled", String.class);

    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandToFulfilment handToFulfilment;
    private final CloseDeclinedOrder closeDeclinedOrder = new CloseDeclinedOrder();
    private final CancelUnansweredOrder cancelUnansweredOrder = new CancelUnansweredOrder();

    public PurchaseOrderConfirmationFlow(final FakeFulfilmentService fulfilment) {
        this.handToFulfilment = new HandToFulfilment(fulfilment);
    }

    @Override
    public StepList<String> getSteps() {
        return StepList.startStep(awaitSupplierAnswer)
                .otherSteps(handToFulfilment, closeDeclinedOrder, cancelUnansweredOrder);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(supplierConfirmed, supplierDeclined, buyerCancelled);
    }

    /** Records that the supplier confirmed the purchase order. */
    @RPC
    public void confirmPurchaseOrder(final Context context, final String note) {
        supplierConfirmed.publish(context, note);
    }

    /** Records that the supplier declined the purchase order. */
    @RPC
    public void declinePurchaseOrder(final Context context, final String note) {
        supplierDeclined.publish(context, note);
    }

    /** Records that the buyer cancelled the purchase order. */
    @RPC
    public void cancelPurchaseOrder(final Context context, final String reason) {
        buyerCancelled.publish(context, reason);
    }

    // dex:group group-id:answer group-label:"Answer"
    // dex:explanation text:"Wait for a supplier answer, a buyer cancel, or the 48-hour deadline."
    static final class AwaitSupplierAnswer implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(final Context context, final String purchaseOrderNumber) {
            return Wait.anyOf(
                    supplierConfirmed.forOne(),
                    supplierDeclined.forOne(),
                    buyerCancelled.forOne(),
                    Timer.byDuration(SUPPLIER_ANSWER_DEADLINE));
        }

        @Override
        public StepDecision execute(final Context context, final String purchaseOrderNumber) {
            if (context.hasTimerFired()) {
                return StepDecision.goTo(CancelUnansweredOrder.class, purchaseOrderNumber);
            }
            if (!supplierConfirmed.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(HandToFulfilment.class, purchaseOrderNumber);
            }
            if (!supplierDeclined.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(CloseDeclinedOrder.class, purchaseOrderNumber);
            }
            return StepDecision.goTo(CancelUnansweredOrder.class, purchaseOrderNumber);
        }
    }

    // dex:group group-id:close group-label:"Close"
    // dex:explanation text:"Hand the confirmed purchase order to fulfilment, once per order."
    static final class HandToFulfilment implements Step<String> {
        private final FakeFulfilmentService fulfilment;

        HandToFulfilment(final FakeFulfilmentService fulfilment) {
            this.fulfilment = fulfilment;
        }

        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String purchaseOrderNumber) {
            fulfilment.handOff(purchaseOrderNumber, "fulfil-" + context.getFlowId());
            return StepDecision.gracefulComplete("confirmed");
        }
    }

    // dex:group group-id:close group-label:"Close"
    // dex:explanation text:"Close a purchase order that the supplier declined."
    static final class CloseDeclinedOrder implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String purchaseOrderNumber) {
            return StepDecision.gracefulComplete("declined");
        }
    }

    // dex:group group-id:close group-label:"Close"
    // dex:explanation text:"Cancel a purchase order that the buyer cancelled or nobody answered in time."
    static final class CancelUnansweredOrder implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String purchaseOrderNumber) {
            return StepDecision.gracefulComplete("cancelled");
        }
    }
}

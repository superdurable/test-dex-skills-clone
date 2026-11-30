package example;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** A single purchase order, retained in Dex for terminal reads. */
public class PurchaseOrderFlow implements Flow<PurchaseOrderFlow.Order> {
    public record Order(String purchaseOrderId) { }
    public record Outcome(String status, String note) { }
    public final Attribute<Outcome> outcome = Attribute.define("outcome", Outcome.class);
    public final Channel<String> confirmations = Channel.define("confirmations", String.class);
    public final Channel<String> declines = Channel.define("declines", String.class);
    public final Channel<String> cancellations = Channel.define("cancellations", String.class);
    private final AwaitSupplierResponse awaitSupplierResponse = new AwaitSupplierResponse();
    private final HandToFulfilment handToFulfilment = new HandToFulfilment();
    private final CloseOrder closeOrder = new CloseOrder();

    @Override public StepList<Order> getSteps() {
        return StepList.startStep(awaitSupplierResponse).otherSteps(handToFulfilment, closeOrder);
    }
    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, confirmations, declines, cancellations);
    }
    @RPC public void confirmPurchaseOrder(Context context, String note) { confirmations.publish(context, note); }
    @RPC public void declinePurchaseOrder(Context context, String note) { declines.publish(context, note); }
    @RPC public void cancelPurchaseOrder(Context context, String reason) { cancellations.publish(context, reason); }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Wait for a supplier response, buyer cancellation, or the 48-hour deadline."
    final class AwaitSupplierResponse implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public Wait waitFor(Context context, Order order) {
            return Wait.anyOf(confirmations.forOne(), declines.forOne(), cancellations.forOne(),
                    Timer.byDuration(Duration.ofHours(48), "supplier-deadline"));
        }
        @Override public StepDecision execute(Context context, Order order) {
            if (context.hasTimerFired()) {
                outcome.set(context, new Outcome("cancelled", "Supplier response deadline expired"));
                return StepDecision.goTo(CloseOrder.class, order);
            }
            List<String> confirmed = confirmations.getConditionResults(context);
            if (!confirmed.isEmpty()) {
                outcome.set(context, new Outcome("confirmed", confirmed.get(0)));
                return StepDecision.goTo(HandToFulfilment.class, order);
            }
            List<String> declined = declines.getConditionResults(context);
            if (!declined.isEmpty()) {
                outcome.set(context, new Outcome("declined", declined.get(0)));
                return StepDecision.goTo(CloseOrder.class, order);
            }
            List<String> cancelled = cancellations.getConditionResults(context);
            outcome.set(context, new Outcome("cancelled", cancelled.get(0)));
            return StepDecision.goTo(CloseOrder.class, order);
        }
    }
    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand a confirmed order to the fulfilment service."
    final class HandToFulfilment implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public StepDecision execute(Context context, Order order) {
            FixedServices.handToFulfilment(order.purchaseOrderId(), context.getFlowId() + ":fulfilment");
            return StepDecision.gracefulComplete(outcome.get(context));
        }
    }
    // dex:group group-id:closure group-label:"Closure"
    // dex:explanation text:"Close a declined or cancelled order."
    final class CloseOrder implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public StepDecision execute(Context context, Order order) {
            FixedServices.close(order.purchaseOrderId(), context.getFlowId() + ":close");
            return StepDecision.gracefulComplete(outcome.get(context));
        }
    }
}

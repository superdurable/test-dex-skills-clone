package example;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

public class PurchaseOrderFlow implements Flow<PurchaseOrderFlow.Order> {
    public record Order(String supplier, String goods) {}
    public record Answer(String note) {}
    public record Outcome(String status, String note) {}

    public final Attribute<Outcome> outcome = Attribute.define("outcome", Outcome.class);
    public final Channel<Answer> confirmations = Channel.define("confirmations", Answer.class);
    public final Channel<Answer> declines = Channel.define("declines", Answer.class);
    public final Channel<String> cancellations = Channel.define("buyer-cancellations", String.class);
    private final AwaitResponse await = new AwaitResponse();
    private final Fulfil fulfil = new Fulfil();
    private final Close close = new Close();

    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, confirmations, declines, cancellations);
    }
    @Override public StepList<Order> getSteps() {
        return StepList.startStep(await).otherSteps(fulfil, close);
    }
    private static void validate(Answer answer) {
        if (answer == null || answer.note() == null || answer.note().isBlank() || answer.note().length() > 500)
            throw new IllegalArgumentException("A note of 1 to 500 characters is required");
    }
    @RPC public void confirmPurchaseOrder(Context context, Answer answer) {
        validate(answer); confirmations.publish(context, answer);
    }
    @RPC public void declinePurchaseOrder(Context context, Answer answer) {
        validate(answer); declines.publish(context, answer);
    }
    @RPC public void cancelPurchaseOrder(Context context) {
        cancellations.publish(context, "buyer");
    }

    // dex:group group-id:response group-label:"Supplier response"
    // dex:explanation text:"Wait for a supplier answer, buyer cancellation, or the deadline."
    final class AwaitResponse implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public Wait waitFor(Context context, Order input) {
            return Wait.anyOf(confirmations.forOne(), declines.forOne(), cancellations.forOne(),
                    Timer.byDuration(Duration.ofHours(48), "response-deadline"));
        }
        @Override public StepDecision execute(Context context, Order input) {
            if (context.hasTimerFired()) {
                outcome.set(context, new Outcome("cancelled", "Response deadline expired"));
                return StepDecision.goTo(Close.class, input);
            }
            List<Answer> confirmed = confirmations.getConditionResults(context);
            if (!confirmed.isEmpty()) {
                outcome.set(context, new Outcome("confirmed", confirmed.get(0).note()));
                return StepDecision.goTo(Fulfil.class, input);
            }
            List<Answer> declined = declines.getConditionResults(context);
            if (!declined.isEmpty()) {
                outcome.set(context, new Outcome("declined", declined.get(0).note()));
                return StepDecision.goTo(Close.class, input);
            }
            outcome.set(context, new Outcome("cancelled", "Cancelled by buyer"));
            return StepDecision.goTo(Close.class, input);
        }
    }
    // dex:group group-id:fulfil group-label:"Fulfil"
    // dex:explanation text:"Hand the confirmed order to fulfilment."
    final class Fulfil implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public StepDecision execute(Context context, Order input) {
            FixedServices.fulfil(context.getFlowId(), input);
            return StepDecision.gracefulComplete("confirmed");
        }
    }
    // dex:group group-id:close group-label:"Close"
    // dex:explanation text:"Close the declined or cancelled order."
    final class Close implements Step<Order> {
        @Override public Class<Order> getInputType() { return Order.class; }
        @Override public StepDecision execute(Context context, Order input) {
            FixedServices.close(context.getFlowId(), input);
            return StepDecision.gracefulComplete("closed");
        }
    }
}

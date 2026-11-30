package example;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** One durable supplier-response lifecycle per purchase order. */
public class PurchaseOrder implements Flow<PurchaseOrder.Input> {
    public record Input(String orderId) {}
    public record Answer(String note) {}
    public record Outcome(String status, String note) {}

    public final Attribute<Outcome> outcome = Attribute.define("outcome", Outcome.class);
    public final Channel<Answer> confirmations = Channel.define("confirmations", Answer.class);
    public final Channel<Answer> declines = Channel.define("declines", Answer.class);
    public final Channel<String> cancellations = Channel.define("buyer-cancellations", String.class);
    private final AwaitAnswer await = new AwaitAnswer();
    private final Fulfil fulfil = new Fulfil();
    private final Close close = new Close();

    @Override public StepList<Input> getSteps() {
        return StepList.startStep(await).otherSteps(fulfil, close);
    }
    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, confirmations, declines, cancellations);
    }
    @RPC public void confirmPurchaseOrder(Context ctx, Answer answer) { confirmations.publish(ctx, answer); }
    @RPC public void declinePurchaseOrder(Context ctx, Answer answer) { declines.publish(ctx, answer); }
    @RPC public void cancelPurchaseOrder(Context ctx) { cancellations.publish(ctx, "cancelled"); }

    final class AwaitAnswer implements Step<Input> {
        public Class<Input> getInputType() { return Input.class; }
        public Wait waitFor(Context ctx, Input input) {
            return Wait.anyOf(confirmations.forOne(), declines.forOne(), cancellations.forOne(),
                    Timer.byDuration(Duration.ofHours(48), "supplier-deadline"));
        }
        public StepDecision execute(Context ctx, Input input) {
            List<Answer> confirmed = confirmations.getConditionResults(ctx);
            List<Answer> declined = declines.getConditionResults(ctx);
            Outcome result;
            if (ctx.hasTimerFired()) result = new Outcome("cancelled", "Supplier deadline expired");
            else if (!confirmed.isEmpty()) result = new Outcome("confirmed", confirmed.get(0).note());
            else if (!declined.isEmpty()) result = new Outcome("declined", declined.get(0).note());
            else result = new Outcome("cancelled", "Cancelled by buyer");
            outcome.set(ctx, result);
            return StepDecision.goTo(result.status().equals("confirmed") ? Fulfil.class : Close.class, input);
        }
    }
    final class Fulfil implements Step<Input> {
        public Class<Input> getInputType() { return Input.class; }
        public StepDecision execute(Context ctx, Input input) {
            FixedServices.fulfil(input.orderId(), ctx.getFlowId() + ":fulfil");
            return StepDecision.forceComplete(outcome.get(ctx));
        }
    }
    final class Close implements Step<Input> {
        public Class<Input> getInputType() { return Input.class; }
        public StepDecision execute(Context ctx, Input input) {
            FixedServices.close(input.orderId(), ctx.getFlowId() + ":close");
            return StepDecision.forceComplete(outcome.get(ctx));
        }
    }
}

package orders;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;
import java.time.Instant;

public class PurchaseOrderFlow implements Flow<String> {
    private static final Duration RESPONSE_WINDOW = Duration.ofHours(48);
    private static final long SIMULTANEOUS_INTERVAL_MILLIS = 100;

    public enum Status { WAITING, CONFIRMED, DECLINED, CANCELLED }
    public enum Reason { SUPPLIER_CONFIRMATION, SUPPLIER_DECLINE, BUYER_CANCELLED, RESPONSE_DEADLINE }
    public enum Action { CONFIRM, DECLINE, CANCEL }

    public record Decision(Status status, Reason reason, String note) {}
    public record OrderAction(Action action, String note) {}
    public record PendingDecline(String note, long intervalEndMillis) {}

    public final Attribute<String> orderNumber = Attribute.define("purchase-order-number", String.class);
    public final Attribute<Decision> decision = Attribute.define("decision", Decision.class);
    public final Attribute<PendingDecline> pendingDecline = Attribute.define(
            "pending-decline", PendingDecline.class);
    public final Attribute<String> fulfilmentNumber = Attribute.define("fulfilment-number", String.class);
    public final Channel<Boolean> decisionChanged = Channel.define("decision-changed", Boolean.class);

    private final FulfilmentClient fulfilment;
    private final AwaitSupplierResponse awaitSupplierResponse = new AwaitSupplierResponse();
    private final SettleDecline settleDecline = new SettleDecline();
    private final HandOffToFulfilment handOffToFulfilment = new HandOffToFulfilment();

    public PurchaseOrderFlow(FulfilmentClient fulfilment) {
        this.fulfilment = fulfilment;
    }

    @Override
    public StepList<String> getSteps() {
        return StepList.startStep(awaitSupplierResponse).otherSteps(settleDecline, handOffToFulfilment);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(orderNumber, decision, pendingDecline, fulfilmentNumber, decisionChanged);
    }

    @RPC(lockAttributes = {"decision"})
    public RPCResult<Boolean> applyAction(Context context, OrderAction input) {
        if (decision.get(context) != null) {
            return RPCResult.of(false);
        }

        Instant now = Instant.now();
        PendingDecline decline = pendingDecline.get(context);
        if (!now.isBefore(deadline(context))) {
            recordDecision(context, decline == null ? timedOut() : declined(decline));
            decisionChanged.publish(context, true);
            return RPCResult.of(false);
        }
        if (decline != null && (input.action() != Action.CONFIRM
                || now.toEpochMilli() >= decline.intervalEndMillis())) {
            return RPCResult.of(false);
        }

        switch (input.action()) {
            case CONFIRM -> recordDecision(context,
                    new Decision(Status.CONFIRMED, Reason.SUPPLIER_CONFIRMATION, input.note()));
            case DECLINE -> {
                long admittedMillis = now.toEpochMilli();
                long intervalEnd = admittedMillis - admittedMillis % SIMULTANEOUS_INTERVAL_MILLIS
                        + SIMULTANEOUS_INTERVAL_MILLIS;
                pendingDecline.set(context, new PendingDecline(input.note(), intervalEnd));
            }
            case CANCEL -> recordDecision(context,
                    new Decision(Status.CANCELLED, Reason.BUYER_CANCELLED, null));
        }
        decisionChanged.publish(context, true);
        return RPCResult.of(true);
    }

    // dex:group group-id:response group-label:"Supplier response"
    // dex:explanation text:"Wait for a decision or cancel the order at the response deadline."
    final class AwaitSupplierResponse implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(decision)).build();
        }

        @Override
        public Wait waitFor(Context context, String number) {
            return Wait.anyOf(
                    decisionChanged.forOne(),
                    Timer.byDuration(timerDelay(deadline(context)), "response-deadline"));
        }

        @Override
        public StepDecision execute(Context context, String number) {
            Decision result = decision.get(context);
            if (result != null && result.status() == Status.CONFIRMED) {
                return StepDecision.goTo(HandOffToFulfilment.class, null);
            }
            if (result != null) {
                return StepDecision.forceComplete(result);
            }
            PendingDecline decline = pendingDecline.get(context);
            if (decline != null) {
                return StepDecision.goTo(SettleDecline.class, null);
            }
            if (!context.hasTimerFired()) {
                throw new IllegalStateException("Decision notification without a decision or decline");
            }
            result = timedOut();
            recordDecision(context, result);
            return StepDecision.forceComplete(result);
        }
    }

    // dex:group group-id:response group-label:"Supplier response"
    // dex:explanation text:"Settle a decline after giving a simultaneous confirmation priority."
    final class SettleDecline implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(decision)).build();
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            PendingDecline decline = pendingDecline.get(context);
            if (decline == null) {
                return Wait.skipImmediately();
            }
            Instant intervalEnd = Instant.ofEpochMilli(decline.intervalEndMillis());
            Instant cutoff = deadline(context);
            return Wait.anyOf(
                    decisionChanged.forOne(),
                    Timer.byDuration(timerDelay(intervalEnd.isBefore(cutoff) ? intervalEnd : cutoff)));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            Decision result = decision.get(context);
            if (result != null && result.status() == Status.CONFIRMED) {
                return StepDecision.goTo(HandOffToFulfilment.class, null);
            }
            if (result == null) {
                result = declined(pendingDecline.get(context));
                recordDecision(context, result);
            }
            return StepDecision.forceComplete(result);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Send the confirmed order to fulfilment and store its receipt."
    final class HandOffToFulfilment implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(20)).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            String receipt = fulfilment.submit(orderNumber.get(context), context.getFlowId());
            fulfilmentNumber.set(context, receipt);
            return StepDecision.forceComplete(decision.get(context));
        }
    }

    private void recordDecision(Context context, Decision result) {
        decision.set(context, result);
        if (pendingDecline.get(context) != null) {
            pendingDecline.delete(context);
        }
    }

    private static Decision declined(PendingDecline decline) {
        return new Decision(Status.DECLINED, Reason.SUPPLIER_DECLINE, decline.note());
    }

    private static Decision timedOut() {
        return new Decision(Status.CANCELLED, Reason.RESPONSE_DEADLINE, null);
    }

    private static Instant deadline(Context context) {
        return context.getFlowStartedAt().plus(RESPONSE_WINDOW);
    }

    private static Duration timerDelay(Instant until) {
        Duration remaining = Duration.between(Instant.now(), until);
        if (remaining.isNegative()) {
            return Duration.ZERO;
        }
        // The SDK transmits whole seconds. Round up to keep the timer from firing early.
        return Duration.ofSeconds(remaining.getSeconds() + (remaining.getNano() == 0 ? 0 : 1));
    }
}

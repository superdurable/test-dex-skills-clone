package com.example.purchaseorders;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Clock;
import java.time.Duration;

public class PurchaseOrderFlow implements Flow<Void> {
    static final Duration RESPONSE_WINDOW = Duration.ofHours(48);

    public enum Status { WAITING, CONFIRMED, DECLINED, CANCELLED }
    public enum Reason { SUPPLIER_CONFIRMED, SUPPLIER_DECLINED, BUYER_CANCELLED, DEADLINE_EXPIRED }
    public enum Handoff { PENDING, HANDED_OFF, FAILED }

    public record Note(String note) {}
    public record ActionResult(boolean accepted, OrderState state) {}
    public record PendingDecline(long receivedAt, String note) {}
    public record OrderState(String number, long deadline, Status status, Reason reason, String note,
                             Long decidedAt, Handoff handoff, String fulfilmentNumber) {
        static OrderState waiting(String number, long deadline) {
            return new OrderState(number, deadline, Status.WAITING, null, null, null, null, null);
        }

        OrderState decide(Status result, Reason reason, String note, long at) {
            return new OrderState(number, deadline, result, reason, note, at,
                    result == Status.CONFIRMED ? Handoff.PENDING : null, null);
        }

        OrderState handoff(Handoff handoff, String fulfilmentNumber) {
            return new OrderState(number, deadline, status, reason, note, decidedAt, handoff,
                    fulfilmentNumber);
        }
    }

    public final Attribute<OrderState> order = Attribute.define("order", OrderState.class);
    private final Attribute<PendingDecline> pendingDecline =
            Attribute.define("pending-decline", PendingDecline.class);
    private final Channel<Boolean> decisionChanged = Channel.define("decision-changed", Boolean.class);

    private final AwaitSupplier awaitSupplier = new AwaitSupplier();
    private final SendToFulfilment sendToFulfilment = new SendToFulfilment();
    private final RecordHandoffFailure recordHandoffFailure = new RecordHandoffFailure();

    private final FulfilmentService fulfilment;
    private final Clock clock;

    PurchaseOrderFlow(FulfilmentService fulfilment, Clock clock) {
        this.fulfilment = fulfilment;
        this.clock = clock;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(order, pendingDecline, decisionChanged);
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(awaitSupplier).otherSteps(sendToFulfilment, recordHandoffFailure);
    }

    @RPC(lockAttributes = {"order"})
    public RPCResult<ActionResult> confirm(Context context, Note note) {
        return RPCResult.of(admit(context, Status.CONFIRMED, Reason.SUPPLIER_CONFIRMED,
                requireNote(note)));
    }

    @RPC(lockAttributes = {"order"})
    public RPCResult<ActionResult> decline(Context context, Note note) {
        return RPCResult.of(admit(context, Status.DECLINED, Reason.SUPPLIER_DECLINED,
                requireNote(note)));
    }

    @RPC(lockAttributes = {"order"})
    public RPCResult<ActionResult> cancel(Context context) {
        return RPCResult.of(admit(context, Status.CANCELLED, Reason.BUYER_CANCELLED, null));
    }

    static String requireNote(Note input) {
        String note = input == null ? null : input.note();
        if (note == null || note.isBlank() || note.codePointCount(0, note.length()) > 500) {
            throw new IllegalArgumentException("note must contain 1 to 500 characters");
        }
        return note;
    }

    private ActionResult admit(Context context, Status requested, Reason reason, String note) {
        OrderState current = order.get(context);
        if (current.status() != Status.WAITING) {
            return new ActionResult(false, current);
        }

        long now = clock.millis();
        PendingDecline decline = pendingDecline.get(context);
        if (decline != null) {
            if (now > decline.receivedAt()) {
                OrderState decided = settleDecline(context, current, decline);
                decisionChanged.publish(context, true);
                return new ActionResult(false, decided);
            }
            if (requested == Status.CONFIRMED && now == decline.receivedAt()) {
                pendingDecline.delete(context);
            } else {
                return new ActionResult(false, current);
            }
        }

        if (now >= current.deadline()) {
            OrderState expired = expire(current);
            order.set(context, expired);
            decisionChanged.publish(context, true);
            return new ActionResult(false, expired);
        }
        if (requested == Status.DECLINED) {
            pendingDecline.set(context, new PendingDecline(now, note));
            decisionChanged.publish(context, true);
            return new ActionResult(true, current);
        }

        OrderState decided = current.decide(requested, reason, note, now);
        order.set(context, decided);
        decisionChanged.publish(context, true);
        return new ActionResult(true, decided);
    }

    private static OrderState expire(OrderState current) {
        return current.decide(Status.CANCELLED, Reason.DEADLINE_EXPIRED, null, current.deadline());
    }

    private OrderState settleDecline(Context context, OrderState current, PendingDecline decline) {
        OrderState decided = current.decide(Status.DECLINED, Reason.SUPPLIER_DECLINED,
                decline.note(), decline.receivedAt());
        order.set(context, decided);
        pendingDecline.delete(context);
        return decided;
    }

    // dex:group group-id:response group-label:"Supplier response"
    // dex:explanation text:"Wait for a response, buyer cancellation, or the 48-hour cutoff and settle the first eligible decision."
    final class AwaitSupplier implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            if (pendingDecline.get(context) != null) {
                // Dex Timers use whole seconds. This fallback is only needed if Execute
                // starts in the same millisecond that the decline was admitted.
                return Wait.anyOf(decisionChanged.forOne(),
                        Timer.byDuration(Duration.ofSeconds(1), "settle-decline"));
            }

            long remaining = Math.max(0, order.get(context).deadline() - clock.millis());
            return Wait.anyOf(decisionChanged.forOne(),
                    Timer.byDuration(Duration.ofSeconds(Math.max(1, (remaining + 999) / 1000)),
                            "supplier-deadline"));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(order)).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            OrderState current = order.get(context);
            if (current.status() == Status.CONFIRMED) {
                return StepDecision.goTo(SendToFulfilment.class, current.number());
            }
            if (current.status() != Status.WAITING) {
                return StepDecision.gracefulComplete();
            }

            PendingDecline decline = pendingDecline.get(context);
            if (decline != null) {
                if (clock.millis() <= decline.receivedAt()) {
                    return StepDecision.goTo(AwaitSupplier.class, null);
                }
                settleDecline(context, current, decline);
                return StepDecision.gracefulComplete();
            }

            if (context.hasTimerFired()) {
                order.set(context, expire(current));
                return StepDecision.gracefulComplete();
            }
            return StepDecision.goTo(AwaitSupplier.class, null);
        }
    }

    // dex:group group-id:handoff group-label:"Fulfilment"
    // dex:explanation text:"Send the confirmed order to fulfilment and record its fulfilment number."
    final class SendToFulfilment implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(6).totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(RecordHandoffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String number) {
            OrderState current = order.get(context);
            try {
                String reference = fulfilment.submit(number);
                order.set(context, current.handoff(Handoff.HANDED_OFF, reference));
                return StepDecision.gracefulComplete();
            } catch (FulfilmentService.Rejected rejected) {
                order.set(context, current.handoff(Handoff.FAILED, null));
                return StepDecision.forceFail(rejected.getMessage());
            }
        }
    }

    // dex:group group-id:handoff group-label:"Fulfilment"
    // dex:explanation text:"Record a failed handoff after the fulfilment retries are exhausted."
    final class RecordHandoffFailure implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(Context context, String number) {
            OrderState current = order.get(context);
            order.set(context, current.handoff(Handoff.FAILED, null));
            return StepDecision.forceFail("Fulfilment handoff retries exhausted");
        }
    }
}

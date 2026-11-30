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
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.time.Duration;
import java.time.Instant;

public class PurchaseOrderFlow implements Flow<PurchaseOrderFlow.Order> {
    private static final Duration RESPONSE_WINDOW = Duration.ofHours(48);
    private static final String STATE = "order-state";

    public enum Status { WAITING, CONFIRMED, DECLINED, CANCELLED }
    public enum Reason { SUPPLIER_CONFIRMATION, SUPPLIER_DECLINE, BUYER_CANCELLED, RESPONSE_DEADLINE }
    public enum Handoff { PENDING, DELIVERED, FAILED }

    public record Order(String purchaseOrderNumber) {}
    public record State(String purchaseOrderNumber, Status status, long respondByEpochMillis,
                        Reason reason, String note, Handoff handoff, String fulfilmentNumber) {
        static State waiting(Order order, Instant placedAt) {
            return new State(order.purchaseOrderNumber(), Status.WAITING,
                    placedAt.plus(RESPONSE_WINDOW).toEpochMilli(), null, null, null, null);
        }

        State decide(Status outcome, Reason cause, String answerNote) {
            return new State(purchaseOrderNumber, outcome, respondByEpochMillis, cause, answerNote,
                    outcome == Status.CONFIRMED ? Handoff.PENDING : null, null);
        }

        State withHandoff(Handoff delivery, String number) {
            return new State(purchaseOrderNumber, status, respondByEpochMillis, reason, note, delivery, number);
        }
    }

    public record ActionResult(boolean accepted, State order) {}
    public record Decline(long arrivalSecond, String note) {
        long settlesAtMillis() {
            return (arrivalSecond + 1) * 1000;
        }
    }

    final Attribute<State> orderState = Attribute.define(STATE, State.class);
    private final Attribute<Decline> firstDecline = Attribute.define("first-decline", Decline.class);
    private final Channel<Boolean> responses = Channel.define("responses", Boolean.class);
    private final FulfilmentService fulfilment;

    private final AwaitResponse awaitResponse = new AwaitResponse();
    private final HandOffToFulfilment handOffToFulfilment = new HandOffToFulfilment();
    private final RecordHandoffFailure recordHandoffFailure = new RecordHandoffFailure();

    public PurchaseOrderFlow(FulfilmentService fulfilment) {
        this.fulfilment = fulfilment;
    }

    @Override
    public StepList<Order> getSteps() {
        return StepList.startStep(awaitResponse).otherSteps(handOffToFulfilment, recordHandoffFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(orderState, firstDecline, responses);
    }

    @RPC(lockAttributes = {STATE})
    public RPCResult<ActionResult> confirm(Context context, String note) {
        return respond(context, Reason.SUPPLIER_CONFIRMATION, note);
    }

    @RPC(lockAttributes = {STATE})
    public RPCResult<ActionResult> decline(Context context, String note) {
        return respond(context, Reason.SUPPLIER_DECLINE, note);
    }

    @RPC(lockAttributes = {STATE})
    public RPCResult<ActionResult> cancel(Context context) {
        return respond(context, Reason.BUYER_CANCELLED, null);
    }

    private RPCResult<ActionResult> respond(Context context, Reason action, String note) {
        State state = orderState.get(context);
        if (state.status() != Status.WAITING) {
            return RPCResult.of(new ActionResult(false, state));
        }

        Instant now = Instant.now();
        Decline pending = firstDecline.get(context);
        if (now.toEpochMilli() >= decisionDeadline(state, pending)) {
            State outcome = expired(state, pending);
            commitResponse(context, outcome);
            return RPCResult.of(new ActionResult(false, outcome));
        }
        if (pending != null && action != Reason.SUPPLIER_CONFIRMATION) {
            return RPCResult.of(new ActionResult(false, state));
        }

        if (action == Reason.SUPPLIER_DECLINE) {
            firstDecline.set(context, new Decline(now.getEpochSecond(), note));
            responses.publish(context, true);
            return RPCResult.of(new ActionResult(true, state));
        }
        Status status = action == Reason.SUPPLIER_CONFIRMATION ? Status.CONFIRMED : Status.CANCELLED;
        State outcome = state.decide(status, action, note);
        commitResponse(context, outcome);
        return RPCResult.of(new ActionResult(true, outcome));
    }

    private void commitResponse(Context context, State outcome) {
        orderState.set(context, outcome);
        firstDecline.delete(context);
        responses.publish(context, true);
    }

    private static long decisionDeadline(State state, Decline pending) {
        return pending == null ? state.respondByEpochMillis()
                : Math.min(state.respondByEpochMillis(), pending.settlesAtMillis());
    }

    private static State expired(State state, Decline pending) {
        if (pending != null) {
            return state.decide(Status.DECLINED, Reason.SUPPLIER_DECLINE, pending.note());
        }
        return state.decide(Status.CANCELLED, Reason.RESPONSE_DEADLINE, null);
    }

    // dex:group group-id:supplier-response group-label:"Supplier response"
    // dex:explanation text:"Resolve the supplier answer, buyer cancellation, or response deadline."
    final class AwaitResponse implements Step<Order> {
        @Override
        public Class<Order> getInputType() {
            return Order.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(orderState))
                    .executeDurability(StepDurability.SYNC)
                    .build();
        }

        @Override
        public Wait waitFor(Context context, Order order) {
            State state = orderState.get(context);
            if (state.status() != Status.WAITING) {
                return Wait.skipImmediately();
            }
            Decline pending = firstDecline.get(context);
            long millis = decisionDeadline(state, pending) - Instant.now().toEpochMilli();
            // Dex Timers resolve to whole seconds. Round up to preserve the business cutoff.
            Duration delay = Duration.ofSeconds(Math.max(0, (millis + 999) / 1000));
            return Wait.anyOf(responses.forOne(), Timer.byDuration(delay, "response-deadline"));
        }

        @Override
        public StepDecision execute(Context context, Order order) {
            State state = orderState.get(context);
            if (state.status() == Status.CONFIRMED) {
                return StepDecision.goTo(HandOffToFulfilment.class, order);
            }
            if (state.status() != Status.WAITING) {
                return StepDecision.gracefulComplete(state);
            }

            Decline pending = firstDecline.get(context);
            if (context.hasTimerFired() || Instant.now().toEpochMilli() >= decisionDeadline(state, pending)) {
                State outcome = expired(state, pending);
                orderState.set(context, outcome);
                firstDecline.delete(context);
                return StepDecision.gracefulComplete(outcome);
            }
            return StepDecision.goTo(AwaitResponse.class, order);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOffToFulfilment implements Step<Order> {
        @Override
        public Class<Order> getInputType() {
            return Order.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeDurability(StepDurability.SYNC)
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .heartbeatTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5)
                            .totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(RecordHandoffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Order order) {
            String number;
            try {
                number = fulfilment.submit(order.purchaseOrderNumber());
            } catch (FulfilmentService.Rejected rejected) {
                System.getLogger(PurchaseOrderFlow.class.getName()).log(
                        System.Logger.Level.WARNING, rejected.getMessage());
                return StepDecision.goTo(RecordHandoffFailure.class, order);
            } catch (IOException unavailable) {
                throw new UncheckedIOException(unavailable);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Fulfilment call interrupted", interrupted);
            }
            State outcome = orderState.get(context).withHandoff(Handoff.DELIVERED, number);
            orderState.set(context, outcome);
            return StepDecision.gracefulComplete(outcome);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record an unsuccessful fulfilment handoff and close the run."
    final class RecordHandoffFailure implements Step<Order> {
        @Override
        public Class<Order> getInputType() {
            return Order.class;
        }

        @Override
        public StepDecision execute(Context context, Order order) {
            State outcome = orderState.get(context).withHandoff(Handoff.FAILED, null);
            orderState.set(context, outcome);
            return StepDecision.gracefulComplete(outcome);
        }
    }
}

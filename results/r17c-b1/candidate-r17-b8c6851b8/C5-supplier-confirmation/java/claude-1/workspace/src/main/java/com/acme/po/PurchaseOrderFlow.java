package com.acme.po;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/**
 * One purchase order awaiting a supplier answer.
 * Outcome status: AWAITING_ANSWER -> CONFIRMED | DECLINED | CANCELLED (final, first event wins).
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
    public static final String AWAITING = "AWAITING_ANSWER";
    public static final String CONFIRMED = "CONFIRMED";
    public static final String DECLINED = "DECLINED";
    public static final String CANCELLED = "CANCELLED";

    public final Attribute<String> status = Attribute.define("po-status", String.class);
    public final Attribute<String> reason = Attribute.define("po-reason", String.class);
    public final Attribute<String> note = Attribute.define("po-note", String.class);
    public final Attribute<String> fulfilmentNumber = Attribute.define("po-fulfilment-number", String.class);
    public final Attribute<String> fulfilmentState = Attribute.define("po-fulfilment-state", String.class);

    public final Channel<String> confirmations = Channel.define("po-confirmations", String.class);
    public final Channel<String> declines = Channel.define("po-declines", String.class);
    public final Channel<String> cancellations = Channel.define("po-cancellations", String.class);

    private final FulfilmentClient fulfilment;
    private final Duration answerWindow;
    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOverToFulfilment handOverToFulfilment = new HandOverToFulfilment();
    private final RecordHandOverFailure recordHandOverFailure = new RecordHandOverFailure();

    public PurchaseOrderFlow(FulfilmentClient fulfilment, Duration answerWindow) {
        this.fulfilment = fulfilment;
        this.answerWindow = answerWindow;
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer).otherSteps(handOverToFulfilment, recordHandOverFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, reason, note, fulfilmentNumber, fulfilmentState,
                confirmations, declines, cancellations);
    }

    // dex:group group-id:answer group-label:"Supplier answer"
    // dex:explanation text:"Wait for the supplier's confirmation or decline, a buyer cancel, or the 48 hour deadline, and record whichever comes first."
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest po) {
            // Same-check tie order across Channels is declaration order: confirmation beats decline.
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    cancellations.forOne(),
                    Timer.byDuration(answerWindow, "supplier-answer-deadline"));
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            // Only the first decision is ever taken; the Step runs once and the Flow ends or moves on.
            List<String> c = confirmations.getConditionResults(context);
            if (c != null && !c.isEmpty()) {
                status.set(context, CONFIRMED);
                note.set(context, c.get(0));
                fulfilmentState.set(context, "PENDING");
                return StepDecision.goTo(HandOverToFulfilment.class, po);
            }
            List<String> d = declines.getConditionResults(context);
            if (d != null && !d.isEmpty()) {
                status.set(context, DECLINED);
                note.set(context, d.get(0));
                return StepDecision.gracefulComplete(DECLINED);
            }
            List<String> x = cancellations.getConditionResults(context);
            if (x != null && !x.isEmpty()) {
                status.set(context, CANCELLED);
                reason.set(context, "BUYER_CANCELLED");
                note.set(context, x.get(0));
                return StepDecision.gracefulComplete(CANCELLED);
            }
            status.set(context, CANCELLED);
            reason.set(context, "NO_ANSWER_WITHIN_DEADLINE");
            return StepDecision.gracefulComplete(CANCELLED);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service and keep its fulfilment number."
    final class HandOverToFulfilment implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(60))
                    .heartbeatTimeout(Duration.ofSeconds(90))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofMinutes(1))
                            .maximumAttempts(20)
                            .totalDuration(Duration.ofHours(1))
                            .build())
                    .onExecuteFailureProceedTo(RecordHandOverFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            try {
                String number = fulfilment.handOver(po.purchaseOrderNumber);
                fulfilmentNumber.set(context, number);
                fulfilmentState.set(context, "HANDED_OVER");
                return StepDecision.gracefulComplete(CONFIRMED);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record that fulfilment hand-over failed; the purchase order stays confirmed."
    final class RecordHandOverFailure implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            fulfilmentState.set(context, "HANDOVER_FAILED");
            return StepDecision.gracefulComplete(CONFIRMED);
        }
    }

    // ---- RPCs: answers are rejected once the outcome is final ----

    @RPC
    public RPCResult<String> confirm(Context context, String noteText) {
        return answer(context, confirmations, noteText);
    }

    @RPC
    public RPCResult<String> decline(Context context, String noteText) {
        return answer(context, declines, noteText);
    }

    @RPC
    public RPCResult<String> cancel(Context context, String noteText) {
        return answer(context, cancellations, noteText);
    }

    private RPCResult<String> answer(Context context, Channel<String> channel, String noteText) {
        String current = status.get(context);
        if (current != null && !AWAITING.equals(current)) {
            return RPCResult.of("IGNORED_FINAL_" + current);
        }
        channel.publish(context, noteText == null ? "" : noteText);
        return RPCResult.of("ACCEPTED");
    }

    @RPC
    public RPCResult<String> getStatus(Context context) {
        String s = status.get(context);
        return RPCResult.of(s == null ? AWAITING : s);
    }
}

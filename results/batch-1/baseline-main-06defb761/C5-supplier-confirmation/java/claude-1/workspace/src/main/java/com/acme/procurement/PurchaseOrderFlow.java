package com.acme.procurement;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/**
 * One purchase order awaiting a supplier answer. The first of confirmation, decline, buyer
 * cancellation or the answer window running out decides the outcome; later input is ignored.
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
    public static final Duration DEFAULT_ANSWER_WINDOW = Duration.ofHours(48);

    public final Attribute<String> outcomeStatus = Attribute.define("outcome-status", String.class);
    public final Attribute<String> outcomeNote = Attribute.define("outcome-note", String.class);
    public final Attribute<String> fulfilmentReference = Attribute.define("fulfilment-reference", String.class);
    public final Channel<String> confirmations = Channel.define("po-confirmations", String.class);
    public final Channel<String> declines = Channel.define("po-declines", String.class);
    public final Channel<String> buyerCancellations = Channel.define("po-buyer-cancellations", String.class);

    private final FulfilmentService fulfilment;
    private final Duration answerWindow;
    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOffToFulfilment handOffToFulfilment = new HandOffToFulfilment();

    public PurchaseOrderFlow(FulfilmentService fulfilment) {
        this(fulfilment, DEFAULT_ANSWER_WINDOW);
    }

    public PurchaseOrderFlow(FulfilmentService fulfilment, Duration answerWindow) {
        this.fulfilment = fulfilment;
        this.answerWindow = answerWindow;
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer).otherSteps(handOffToFulfilment);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcomeStatus, outcomeNote, fulfilmentReference,
                confirmations, declines, buyerCancellations);
    }

    /** Decides the outcome. The first ready Condition wins; a confirmation is listed before a decline. */
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest order) {
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    buyerCancellations.forOne(),
                    Timer.byDuration(answerWindow));
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            String id = order.purchaseOrderId();
            if (context.hasTimerFired()) {
                return close(context, id, PurchaseOrderOutcome.Status.CANCELLED,
                        "no supplier answer within " + answerWindow);
            }
            List<String> confirmed = confirmations.getConditionResults(context);
            if (!confirmed.isEmpty()) {
                record(context, PurchaseOrderOutcome.Status.CONFIRMED, confirmed.get(0));
                return StepDecision.goTo(HandOffToFulfilment.class, order);
            }
            List<String> declined = declines.getConditionResults(context);
            if (!declined.isEmpty()) {
                return close(context, id, PurchaseOrderOutcome.Status.DECLINED, declined.get(0));
            }
            List<String> cancelled = buyerCancellations.getConditionResults(context);
            return close(context, id, PurchaseOrderOutcome.Status.CANCELLED,
                    cancelled.isEmpty() ? "cancelled by buyer" : cancelled.get(0));
        }

        private StepDecision close(Context context, String id, PurchaseOrderOutcome.Status status, String note) {
            record(context, status, note);
            return StepDecision.forceComplete(new PurchaseOrderOutcome(id, status, note));
        }
    }

    /** Hands a confirmed order to fulfilment; the outcome is already CONFIRMED and final. */
    final class HandOffToFulfilment implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            String reference = fulfilment.handOff(order, context.getFlowId() + "-fulfilment");
            fulfilmentReference.set(context, reference);
            String note = outcomeNote.get(context);
            return StepDecision.gracefulComplete(
                    new PurchaseOrderOutcome(order.purchaseOrderId(), PurchaseOrderOutcome.Status.CONFIRMED, note));
        }
    }

    private void record(Context context, PurchaseOrderOutcome.Status status, String note) {
        outcomeStatus.set(context, status.name());
        outcomeNote.set(context, note == null ? "" : note);
    }

    @RPC
    public RPCResult<AnswerReceipt> confirmPurchaseOrder(Context context, SupplierAnswer answer) {
        return submit(context, confirmations, answer);
    }

    @RPC
    public RPCResult<AnswerReceipt> declinePurchaseOrder(Context context, SupplierAnswer answer) {
        return submit(context, declines, answer);
    }

    @RPC
    public RPCResult<AnswerReceipt> cancelPurchaseOrder(Context context, SupplierAnswer reason) {
        return submit(context, buyerCancellations, reason);
    }

    private RPCResult<AnswerReceipt> submit(Context context, Channel<String> channel, SupplierAnswer answer) {
        String decided = outcomeStatus.get(context);
        if (decided != null) {
            return RPCResult.of(new AnswerReceipt(false, decided));
        }
        channel.publish(context, answer == null || answer.note() == null ? "" : answer.note());
        return RPCResult.of(new AnswerReceipt(true, null));
    }
}

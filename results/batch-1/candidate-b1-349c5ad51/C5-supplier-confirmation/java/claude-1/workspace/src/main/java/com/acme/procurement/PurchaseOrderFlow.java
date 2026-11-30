package com.acme.procurement;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/**
 * One purchase order waiting for its supplier. The first of a confirmation, a decline, a buyer
 * cancellation or the 48 hour Timer decides the outcome; nothing later changes it.
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderFlow.PurchaseOrderRequest> {

    public static final Duration SUPPLIER_ANSWER_DEADLINE = Duration.ofHours(48);

    public static final String AWAITING_ANSWER = "AWAITING_SUPPLIER_ANSWER";
    public static final String CONFIRMED = "CONFIRMED";
    public static final String DECLINED = "DECLINED";
    public static final String CANCELLED = "CANCELLED";

    public record PurchaseOrderRequest(String purchaseOrderId, String supplierId, String buyerId, String description) {}

    public record AnswerNote(String note) {}

    public record Outcome(String purchaseOrderId, String outcome, String note) {}

    /** Fixed-result stand-in for the fulfilment service. */
    public interface FulfilmentService {
        String handOffConfirmedOrder(String idempotencyKey, PurchaseOrderRequest order, String supplierNote);
    }

    // dex:indexed-attribute attribute-key:order-status index-key:keyword1 index-type:keyword value-type:string description:"Waiting, confirmed, declined or cancelled."
    public final Attribute<String> orderStatus = Attribute.define(
            "order-status", String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<String> outcomeNote = Attribute.define("outcome-note", String.class);
    public final Attribute<String> outcomeReason = Attribute.define("outcome-reason", String.class);
    public final Attribute<String> fulfilmentReference = Attribute.define("fulfilment-reference", String.class);
    public final Attribute<String> fulfilmentStatus = Attribute.define("fulfilment-status", String.class);

    public final Channel<AnswerNote> confirmations = Channel.define("po-confirmations", AnswerNote.class);
    public final Channel<AnswerNote> declines = Channel.define("po-declines", AnswerNote.class);
    public final Channel<AnswerNote> buyerCancellations = Channel.define("po-buyer-cancellations", AnswerNote.class);

    private final FulfilmentService fulfilment;
    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOffToFulfilment handOffToFulfilment = new HandOffToFulfilment();
    private final RecordHandOffFailure recordHandOffFailure = new RecordHandOffFailure();

    public PurchaseOrderFlow(FulfilmentService fulfilment) {
        this.fulfilment = fulfilment;
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer).otherSteps(handOffToFulfilment, recordHandOffFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(orderStatus, outcomeNote, outcomeReason, fulfilmentReference, fulfilmentStatus,
                confirmations, declines, buyerCancellations);
    }

    // dex:group group-id:answer group-label:"Supplier answer"
    // dex:explanation text:"Race confirmation, decline, buyer cancellation and the 48 hour deadline; the first one decides."
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest order) {
            orderStatus.set(context, AWAITING_ANSWER);
            // Declaration order is priority: a confirmation beats a decline arriving at the same moment.
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    buyerCancellations.forOne(),
                    Timer.byDuration(SUPPLIER_ANSWER_DEADLINE, "supplier-answer-deadline"));
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            List<AnswerNote> confirmed = confirmations.getConditionResults(context);
            if (confirmed != null && !confirmed.isEmpty()) {
                String note = confirmed.get(0).note();
                orderStatus.set(context, CONFIRMED);
                outcomeNote.set(context, note);
                fulfilmentStatus.set(context, "PENDING");
                return StepDecision.goTo(HandOffToFulfilment.class, new HandOff(order, note));
            }
            List<AnswerNote> declined = declines.getConditionResults(context);
            if (declined != null && !declined.isEmpty()) {
                return close(context, order, DECLINED, declined.get(0).note(), "supplier declined");
            }
            List<AnswerNote> cancelled = buyerCancellations.getConditionResults(context);
            if (cancelled != null && !cancelled.isEmpty()) {
                return close(context, order, CANCELLED, cancelled.get(0).note(), "buyer cancelled");
            }
            if (context.hasTimerFired()) {
                return close(context, order, CANCELLED, "No supplier answer within 48 hours", "supplier answer deadline");
            }
            throw new IllegalStateException("supplier answer wait finished without a result");
        }

        private StepDecision close(Context context, PurchaseOrderRequest order, String outcome, String note, String reason) {
            orderStatus.set(context, outcome);
            outcomeNote.set(context, note);
            outcomeReason.set(context, reason);
            return StepDecision.forceComplete(new Outcome(order.purchaseOrderId(), outcome, note));
        }
    }

    public record HandOff(PurchaseOrderRequest order, String supplierNote) {}

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOffToFulfilment implements Step<HandOff> {
        @Override
        public Class<HandOff> getInputType() {
            return HandOff.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .executeDurability(StepDurability.SYNC)
                    .onExecuteFailureProceedTo(RecordHandOffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, HandOff handOff) {
            // The Flow ID is stable across retries and makes the hand-off idempotent.
            String reference = fulfilment.handOffConfirmedOrder(
                    context.getFlowId() + "-fulfilment", handOff.order(), handOff.supplierNote());
            fulfilmentReference.set(context, reference);
            fulfilmentStatus.set(context, "HANDED_OFF");
            return StepDecision.forceComplete(
                    new Outcome(handOff.order().purchaseOrderId(), CONFIRMED, handOff.supplierNote()));
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record that the fulfilment hand-off failed after retries; the confirmation stands."
    final class RecordHandOffFailure implements Step<HandOff> {
        @Override
        public Class<HandOff> getInputType() {
            return HandOff.class;
        }

        @Override
        public StepDecision execute(Context context, HandOff handOff) {
            fulfilmentStatus.set(context, "HAND_OFF_FAILED");
            return StepDecision.forceFail("fulfilment hand-off failed for " + handOff.order().purchaseOrderId());
        }
    }

    /** The outcome of an answer RPC: the decided state when the order is already closed to answers. */
    @RPC
    public RPCResult<String> confirmPurchaseOrder(Context context, AnswerNote note) {
        return publishAnswer(context, confirmations, note);
    }

    @RPC
    public RPCResult<String> declinePurchaseOrder(Context context, AnswerNote note) {
        return publishAnswer(context, declines, note);
    }

    @RPC
    public RPCResult<String> cancelPurchaseOrder(Context context, AnswerNote note) {
        return publishAnswer(context, buyerCancellations, note);
    }

    private RPCResult<String> publishAnswer(Context context, Channel<AnswerNote> channel, AnswerNote note) {
        String status = orderStatus.get(context);
        if (status != null && !AWAITING_ANSWER.equals(status)) {
            return RPCResult.of(status); // already decided: a late answer changes nothing
        }
        channel.publish(context, note);
        return RPCResult.of(AWAITING_ANSWER);
    }
}

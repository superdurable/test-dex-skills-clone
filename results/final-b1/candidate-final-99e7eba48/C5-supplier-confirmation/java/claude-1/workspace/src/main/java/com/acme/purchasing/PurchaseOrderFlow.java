package com.acme.purchasing;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * One purchase order awaiting its supplier's answer.
 *
 * <p>The first of confirmation, decline, buyer cancellation, or the 48 hour deadline decides the
 * outcome. Only {@link AwaitSupplierAnswer} writes the outcome, once, so nothing that arrives
 * afterwards changes it. If a confirmation arrives at the same moment as anything else, the
 * confirmation counts; a decline beats a buyer cancellation and the deadline.
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
    public static final String CONFIRMED = "CONFIRMED";
    public static final String DECLINED = "DECLINED";
    public static final String CANCELLED = "CANCELLED";

    /** Why a cancelled purchase order was cancelled. */
    public static final String CANCEL_NO_ANSWER = "no answer within 48 hours";

    /** Final outcome; absent while the purchase order waits for an answer. */
    // dex:indexed-attribute attribute-key:outcome index-key:keyword1 index-type:keyword value-type:string description:"Final outcome"
    public final Attribute<String> outcome = Attribute.define(
            "outcome", String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<String> outcomeNote = Attribute.define("outcome-note", String.class);
    public final Attribute<String> fulfilmentStatus = Attribute.define("fulfilment-status", String.class);
    public final Attribute<String> fulfilmentReference = Attribute.define("fulfilment-reference", String.class);

    public final Channel<SupplierAnswer> confirmations =
            Channel.define("supplier-confirmations", SupplierAnswer.class);
    public final Channel<SupplierAnswer> declines =
            Channel.define("supplier-declines", SupplierAnswer.class);
    public final Channel<BuyerCancellation> buyerCancellations =
            Channel.define("buyer-cancellations", BuyerCancellation.class);

    private final FulfilmentService fulfilment;
    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOffToFulfilment handOffToFulfilment = new HandOffToFulfilment();
    private final RecordFulfilmentHandoffFailure recordFulfilmentHandoffFailure =
            new RecordFulfilmentHandoffFailure();

    public PurchaseOrderFlow(FulfilmentService fulfilment) {
        this.fulfilment = fulfilment;
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer)
                .otherSteps(handOffToFulfilment, recordFulfilmentHandoffFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, outcomeNote, fulfilmentStatus, fulfilmentReference,
                confirmations, declines, buyerCancellations);
    }

    // RPCs only publish; the waiting Step decides. They read the outcome to tell late callers.

    @RPC
    public RPCResult<AnswerReceipt> confirmPurchaseOrder(Context context, SupplierAnswer answer) {
        String decided = outcome.get(context);
        if (decided != null) {
            return RPCResult.of(new AnswerReceipt(false, decided));
        }
        confirmations.publish(context, answer);
        return RPCResult.of(new AnswerReceipt(true, null));
    }

    @RPC
    public RPCResult<AnswerReceipt> declinePurchaseOrder(Context context, SupplierAnswer answer) {
        String decided = outcome.get(context);
        if (decided != null) {
            return RPCResult.of(new AnswerReceipt(false, decided));
        }
        declines.publish(context, answer);
        return RPCResult.of(new AnswerReceipt(true, null));
    }

    @RPC
    public RPCResult<AnswerReceipt> cancelPurchaseOrder(Context context, BuyerCancellation cancellation) {
        String decided = outcome.get(context);
        if (decided != null) {
            return RPCResult.of(new AnswerReceipt(false, decided));
        }
        buyerCancellations.publish(context, cancellation);
        return RPCResult.of(new AnswerReceipt(true, null));
    }

    @RPC
    public RPCResult<String> getPurchaseOrderOutcome(Context context) {
        return RPCResult.of(outcome.get(context));
    }

    /** Races the supplier's answers, the buyer's cancellation and the 48 hour deadline. */
    // dex:group group-id:answer group-label:"Supplier answer"
    // dex:explanation text:"Wait for the supplier to confirm or decline, the buyer to cancel, or 48 hours to pass, and record the first."
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLoadChannel(confirmations)
                    .addExecuteLoadChannel(declines)
                    .addExecuteLoadChannel(buyerCancellations)
                    .build();
        }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest order) {
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    buyerCancellations.forOne(),
                    Timer.byDuration(Duration.ofHours(48), "supplier-answer-deadline"));
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            // The winner's message is consumed; a simultaneous one is still pending. Look at both
            // so the priority holds even when the Timer or another Channel won the race.
            List<SupplierAnswer> confirmed = arrivals(context, confirmations);
            if (!confirmed.isEmpty()) {
                outcome.set(context, CONFIRMED);
                outcomeNote.set(context, confirmed.get(0).note());
                return StepDecision.goTo(HandOffToFulfilment.class, order);
            }
            List<SupplierAnswer> declined = arrivals(context, declines);
            if (!declined.isEmpty()) {
                outcome.set(context, DECLINED);
                outcomeNote.set(context, declined.get(0).note());
                return StepDecision.gracefulComplete(DECLINED);
            }
            List<BuyerCancellation> cancelled = arrivals(context, buyerCancellations);
            outcome.set(context, CANCELLED);
            outcomeNote.set(context, cancelled.isEmpty() ? CANCEL_NO_ANSWER : cancelled.get(0).reason());
            return StepDecision.gracefulComplete(CANCELLED);
        }
    }

    private static <T> List<T> arrivals(Context context, Channel<T> channel) {
        List<T> all = new ArrayList<>();
        try {
            all.addAll(channel.getConditionResults(context));
        } catch (RuntimeException notTheWinner) {
            // This Channel's condition did not win; only pending messages can exist.
        }
        for (ChannelMessage<T> pending : channel.pendingMessages(context)) {
            all.add(pending.getValue());
        }
        return all;
    }

    /** Hands a confirmed purchase order to the fulfilment service, idempotently. */
    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOffToFulfilment implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofMinutes(5))
                            .build())
                    .onExecuteFailureProceedTo(RecordFulfilmentHandoffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            FulfilmentService.FulfilmentHandoff handoff = fulfilment.handOff(
                    order.poNumber(), order.supplierId(), context.getFlowId() + "-fulfilment");
            fulfilmentStatus.set(context, handoff.status());
            fulfilmentReference.set(context, handoff.reference());
            return StepDecision.gracefulComplete(CONFIRMED);
        }
    }

    /** The purchase order stays confirmed; the failed handoff is recorded for an operator. */
    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record that the fulfilment handoff failed so an operator can follow up."
    final class RecordFulfilmentHandoffFailure implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest order) {
            fulfilmentStatus.set(context, "HANDOFF_FAILED");
            return StepDecision.forceFail("fulfilment handoff failed for " + order.poNumber());
        }
    }
}

/** Business facts supplied by the buyer when a purchase order is placed. */
record PurchaseOrderRequest(String poNumber, String supplierId, String summary) {
}

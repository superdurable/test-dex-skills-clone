package com.acme.po;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/**
 * One purchase order awaiting a supplier answer. The first of confirmation, decline,
 * buyer cancellation or the answer deadline decides; later input never changes it.
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
    public static final String AWAITING = "AWAITING_ANSWER";
    public static final String CONFIRMED = "CONFIRMED";
    public static final String DECLINED = "DECLINED";
    public static final String CANCELLED = "CANCELLED";

    public final Attribute<String> outcome = Attribute.define("po-outcome", String.class);
    public final Attribute<String> outcomeNote = Attribute.define("po-outcome-note", String.class);
    public final Attribute<String> cancelReason = Attribute.define("po-cancel-reason", String.class);
    public final Attribute<String> fulfilmentNumber = Attribute.define("po-fulfilment-number", String.class);
    public final Attribute<String> fulfilmentStatus = Attribute.define("po-fulfilment-status", String.class);
    // Declaration order matters: Confirm first, so a simultaneous confirm + decline resolves to confirm.
    public final Channel<String> confirmations = Channel.define("po-confirmations", String.class);
    public final Channel<String> declines = Channel.define("po-declines", String.class);
    public final Channel<String> buyerCancels = Channel.define("po-buyer-cancels", String.class);

    private final FulfilmentClient fulfilment;
    private final Duration answerWindow;
    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOverToFulfilment handOver = new HandOverToFulfilment();
    private final RecordHandOverFailure recordFailure = new RecordHandOverFailure();

    public PurchaseOrderFlow(FulfilmentClient fulfilment, Duration answerWindow) {
        this.fulfilment = fulfilment;
        this.answerWindow = answerWindow;
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer).otherSteps(handOver, recordFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, outcomeNote, cancelReason, fulfilmentNumber, fulfilmentStatus,
                confirmations, declines, buyerCancels);
    }

    // dex:group group-id:answer group-label:"Supplier answer"
    // dex:explanation text:"Wait for the supplier, a buyer cancellation or the deadline; the first one decides."
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest po) {
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    buyerCancels.forOne(),
                    Timer.byDuration(answerWindow, "answer-deadline"));
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            // A message published before the Wait started also counts; ties go to the earlier Condition.
            List<String> c = confirmations.getConditionResults(context);
            if (c != null && !c.isEmpty()) {
                outcome.set(context, CONFIRMED);
                outcomeNote.set(context, c.get(0));
                return StepDecision.goTo(HandOverToFulfilment.class, po);
            }
            List<String> d = declines.getConditionResults(context);
            if (d != null && !d.isEmpty()) {
                outcome.set(context, DECLINED);
                outcomeNote.set(context, d.get(0));
                return StepDecision.gracefulComplete(DECLINED);
            }
            List<String> b = buyerCancels.getConditionResults(context);
            if (b != null && !b.isEmpty()) {
                outcome.set(context, CANCELLED);
                cancelReason.set(context, "BUYER_CANCELLED");
                outcomeNote.set(context, b.get(0));
                return StepDecision.gracefulComplete(CANCELLED);
            }
            outcome.set(context, CANCELLED);
            cancelReason.set(context, "NO_ANSWER_WITHIN_DEADLINE");
            outcomeNote.set(context, "No supplier answer within the deadline");
            return StepDecision.gracefulComplete(CANCELLED);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOverToFulfilment implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(60))
                    .heartbeatTimeout(Duration.ofSeconds(90))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(8)
                            .totalDuration(Duration.ofMinutes(30)).build())
                    .onExecuteFailureProceedTo(RecordHandOverFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            try {
                String number = fulfilment.handOver(po.purchaseOrderNumber);
                fulfilmentNumber.set(context, number);
                fulfilmentStatus.set(context, "HANDED_OVER");
                return StepDecision.gracefulComplete(CONFIRMED);
            } catch (RuntimeException e) {
                throw e;
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record that the fulfilment hand-over could not be completed; the order stays confirmed."
    final class RecordHandOverFailure implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() { return PurchaseOrderRequest.class; }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest po) {
            fulfilmentStatus.set(context, "HAND_OVER_FAILED");
            return StepDecision.gracefulComplete(CONFIRMED);
        }
    }

    // ---- RPCs: each returns the final outcome if one exists, otherwise "ACCEPTED" ----

    private String decidedOrAccepted(Context context) {
        String o = outcome.get(context);
        return (o == null || AWAITING.equals(o)) ? null : o;
    }

    @RPC
    public RPCResult<String> confirm(Context context, Reply reply) {
        String done = decidedOrAccepted(context);
        if (done != null) return RPCResult.of(done);
        confirmations.publish(context, note(reply));
        return RPCResult.of("ACCEPTED");
    }

    @RPC
    public RPCResult<String> decline(Context context, Reply reply) {
        String done = decidedOrAccepted(context);
        if (done != null) return RPCResult.of(done);
        declines.publish(context, note(reply));
        return RPCResult.of("ACCEPTED");
    }

    @RPC
    public RPCResult<String> cancel(Context context, Reply reply) {
        String done = decidedOrAccepted(context);
        if (done != null) return RPCResult.of(done);
        buyerCancels.publish(context, note(reply));
        return RPCResult.of("ACCEPTED");
    }

    private static String note(Reply r) { return r == null || r.note == null ? "" : r.note; }
}

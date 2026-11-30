package com.acme.po;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.*;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;

/**
 * One purchase order awaiting its supplier. The first of: confirmation, decline, buyer
 * cancellation or the answer deadline decides the outcome; later input never changes it.
 */
public class PurchaseOrderFlow implements Flow<PurchaseOrderRequest> {
    public static final String CONFIRMED = "CONFIRMED";
    public static final String DECLINED = "DECLINED";
    public static final String CANCELLED = "CANCELLED";

    /** Final outcome; written once, under the lock shared with the answering RPCs. */
    public final Attribute<String> outcome = Attribute.define("outcome", String.class);
    public final Attribute<String> outcomeNote = Attribute.define("outcome-note", String.class);
    /** TIMEOUT or BUYER, only for CANCELLED. */
    public final Attribute<String> cancelReason = Attribute.define("cancel-reason", String.class);
    public final Attribute<String> fulfilmentNumber = Attribute.define("fulfilment-number", String.class);
    /** HANDED_OVER or HANDOFF_FAILED, only for CONFIRMED. */
    public final Attribute<String> fulfilmentStatus = Attribute.define("fulfilment-status", String.class);

    public final Channel<String> confirmations = Channel.define("confirmations", String.class);
    public final Channel<String> declines = Channel.define("declines", String.class);
    public final Channel<String> buyerCancellations = Channel.define("buyer-cancellations", String.class);

    private final Duration answerDeadline;
    private final String servicesUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper mapper = new ObjectMapper();

    private final AwaitSupplierAnswer awaitSupplierAnswer = new AwaitSupplierAnswer();
    private final HandOverToFulfilment handOverToFulfilment = new HandOverToFulfilment();
    private final RecordHandoffFailure recordHandoffFailure = new RecordHandoffFailure();

    public PurchaseOrderFlow(Duration answerDeadline, String servicesUrl) {
        this.answerDeadline = answerDeadline;
        this.servicesUrl = servicesUrl.replaceAll("/+$", "");
    }

    @Override
    public StepList<PurchaseOrderRequest> getSteps() {
        return StepList.startStep(awaitSupplierAnswer).otherSteps(handOverToFulfilment, recordHandoffFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, outcomeNote, cancelReason, fulfilmentNumber, fulfilmentStatus,
                confirmations, declines, buyerCancellations);
    }

    /** Result of an answering RPC: whether it counted, and the final outcome now on record. */
    public record AnswerResult(boolean accepted, String outcome) {
        public AnswerResult() {
            this(false, null);
        }
    }

    private AnswerResult admit(Context context, Channel<String> channel, String note) {
        String decided = outcome.get(context);
        if (decided != null) {
            return new AnswerResult(false, decided);
        }
        channel.publish(context, note == null ? "" : note);
        return new AnswerResult(true, null);
    }

    @RPC(lockAttributes = {"outcome"})
    public RPCResult<AnswerResult> confirmPurchaseOrder(Context context, String note) {
        return RPCResult.of(admit(context, confirmations, note));
    }

    @RPC(lockAttributes = {"outcome"})
    public RPCResult<AnswerResult> declinePurchaseOrder(Context context, String note) {
        return RPCResult.of(admit(context, declines, note));
    }

    @RPC(lockAttributes = {"outcome"})
    public RPCResult<AnswerResult> cancelPurchaseOrder(Context context, String note) {
        return RPCResult.of(admit(context, buyerCancellations, note));
    }

    // dex:group group-id:supplier-answer group-label:"Supplier answer"
    // dex:explanation text:"Wait for the supplier to confirm or decline, a buyer cancellation, or the deadline, and record the first."
    final class AwaitSupplierAnswer implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public Wait waitFor(Context context, PurchaseOrderRequest input) {
            // Declaration order is the tie-break: confirmation, decline, buyer cancellation.
            return Wait.anyOf(
                    confirmations.forOne(),
                    declines.forOne(),
                    buyerCancellations.forOne(),
                    Timer.byDuration(answerDeadline, "supplier-answer-deadline"));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(outcome))
                    .addExecuteLoadChannel(confirmations)
                    .addExecuteLoadChannel(declines)
                    .addExecuteLoadChannel(buyerCancellations)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest input) {
            String decided;
            String note = "";
            List<String> consumed;
            if (!(consumed = confirmations.getConditionResults(context)).isEmpty()) {
                decided = CONFIRMED;
                note = consumed.get(0);
            } else if (!(consumed = declines.getConditionResults(context)).isEmpty()) {
                decided = DECLINED;
                note = consumed.get(0);
            } else if (!(consumed = buyerCancellations.getConditionResults(context)).isEmpty()) {
                decided = CANCELLED;
                note = consumed.get(0);
                cancelReason.set(context, "BUYER");
            } else {
                // The deadline fired. An answer admitted before this commit counts as earlier.
                if (confirmations.size(context) > 0) {
                    decided = CONFIRMED;
                    note = confirmations.pendingMessages(context).get(0).getValue();
                } else if (declines.size(context) > 0) {
                    decided = DECLINED;
                    note = declines.pendingMessages(context).get(0).getValue();
                } else if (buyerCancellations.size(context) > 0) {
                    decided = CANCELLED;
                    note = buyerCancellations.pendingMessages(context).get(0).getValue();
                    cancelReason.set(context, "BUYER");
                } else {
                    decided = CANCELLED;
                    note = "No supplier answer before the deadline";
                    cancelReason.set(context, "TIMEOUT");
                }
            }
            outcome.set(context, decided);
            outcomeNote.set(context, note);
            if (CONFIRMED.equals(decided)) {
                return StepDecision.goTo(HandOverToFulfilment.class, input);
            }
            return StepDecision.gracefulComplete(decided);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOverToFulfilment implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .heartbeatTimeout(Duration.ofSeconds(60))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(8).build())
                    .onExecuteFailureProceedTo(RecordHandoffFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest input) {
            try {
                String body = mapper.writeValueAsString(Map.of("purchase_order_number", input.purchaseOrderNumber()));
                HttpRequest request = HttpRequest.newBuilder(URI.create(servicesUrl + "/fulfilment/purchase-orders"))
                        .timeout(Duration.ofSeconds(15))
                        .header("Content-Type", "application/json")
                        // The PO number is the stable key across retries.
                        .header("Idempotency-Key", input.purchaseOrderNumber())
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build();
                HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() != 200) {
                    throw new IllegalStateException("fulfilment returned " + response.statusCode() + ": " + response.body());
                }
                JsonNode json = mapper.readTree(response.body());
                fulfilmentNumber.set(context, json.get("fulfilment_number").asText());
                fulfilmentStatus.set(context, "HANDED_OVER");
                return StepDecision.gracefulComplete(CONFIRMED);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupted", e);
            } catch (IOException e) {
                throw new IllegalStateException("fulfilment call failed", e);
            }
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Record that the fulfilment handover failed after all retries; the confirmation stands."
    final class RecordHandoffFailure implements Step<PurchaseOrderRequest> {
        @Override
        public Class<PurchaseOrderRequest> getInputType() {
            return PurchaseOrderRequest.class;
        }

        @Override
        public StepDecision execute(Context context, PurchaseOrderRequest input) {
            fulfilmentStatus.set(context, "HANDOFF_FAILED");
            return StepDecision.gracefulComplete(CONFIRMED);
        }
    }
}

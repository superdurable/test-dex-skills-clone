package com.acme.po;

import io.superdurable.dex.*;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * One run per purchase order (Flow ID = PO number). The supplier answer, a buyer cancel and the
 * 48h Timer race in one waiting Step. The first committed decision is final; the outcome is stored
 * in an Attribute that stays readable after the Flow closes.
 */
public class PurchaseOrderFlow implements Flow<PoRequest> {
    public static final Duration SUPPLIER_WINDOW = Duration.ofHours(48);
    public static final String DEADLINE_TIMER = "supplier-deadline";

    public static final String PENDING = "pending";
    public static final String CONFIRMED = "confirmed";
    public static final String DECLINED = "declined";
    public static final String CANCELLED = "cancelled";

    public final Attribute<String> outcome = Attribute.define("outcome", String.class);
    public final Attribute<String> outcomeReason = Attribute.define("outcome-reason", String.class);
    public final Attribute<String> outcomeNote = Attribute.define("outcome-note", String.class);
    public final Attribute<String> fulfilmentNumber = Attribute.define("fulfilment-number", String.class);
    public final Attribute<Boolean> windowClosed = Attribute.define("window-closed", Boolean.class);

    // Declaration order is the tie-break order: confirmation > decline > buyer cancel.
    public final Channel<String> confirmations = Channel.define("confirmations", String.class);
    public final Channel<String> declines = Channel.define("declines", String.class);
    public final Channel<String> buyerCancels = Channel.define("buyer-cancels", String.class);

    private final String servicesUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper mapper = new ObjectMapper();
    private final Duration supplierWindow;

    private final AwaitAnswer awaitAnswer = new AwaitAnswer();
    private final HandOffToFulfilment handOff = new HandOffToFulfilment();

    public PurchaseOrderFlow(String servicesUrl) { this(servicesUrl, SUPPLIER_WINDOW); }

    public PurchaseOrderFlow(String servicesUrl, Duration supplierWindow) {
        this.servicesUrl = servicesUrl;
        this.supplierWindow = supplierWindow;
    }

    @Override
    public StepList<PoRequest> getSteps() {
        return StepList.startStep(awaitAnswer).otherSteps(handOff);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(outcome, outcomeReason, outcomeNote, fulfilmentNumber, windowClosed,
                confirmations, declines, buyerCancels);
    }

    // ---- RPCs: admission. Transactional + same lock as the deciding Execute. ----

    @RPC(isTransactional = true, lockAttributes = {"window-closed"})
    public RPCResult<Answer> confirmPurchaseOrder(Context context, String note) {
        return admit(context, confirmations, note);
    }

    @RPC(isTransactional = true, lockAttributes = {"window-closed"})
    public RPCResult<Answer> declinePurchaseOrder(Context context, String note) {
        return admit(context, declines, note);
    }

    @RPC(isTransactional = true, lockAttributes = {"window-closed"})
    public RPCResult<Answer> cancelPurchaseOrder(Context context, String note) {
        return admit(context, buyerCancels, note);
    }

    private RPCResult<Answer> admit(Context context, Channel<String> channel, String note) {
        if (Boolean.TRUE.equals(windowClosed.get(context))) {
            return RPCResult.of(new Answer(false, outcome.get(context)));
        }
        channel.publish(context, note == null ? "" : note);
        return RPCResult.of(new Answer(true, PENDING));
    }

    // ---- Steps ----

    // dex:group group-id:answer group-label:"Answer"
    // dex:explanation text:"Wait for the supplier, a buyer cancel or the 48 hour deadline and record the first outcome."
    final class AwaitAnswer implements Step<PoRequest> {
        @Override public Class<PoRequest> getInputType() { return PoRequest.class; }

        @Override
        public Wait waitFor(Context context, PoRequest in) {
            if (in.lateCheck) {
                return Wait.anyOf(confirmations.forOne(), declines.forOne(), buyerCancels.forOne());
            }
            return Wait.anyOf(confirmations.forOne(), declines.forOne(), buyerCancels.forOne(),
                    Timer.byDuration(supplierWindow, DEADLINE_TIMER));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(windowClosed))
                    .addExecuteLoadChannel(confirmations)
                    .addExecuteLoadChannel(declines)
                    .addExecuteLoadChannel(buyerCancels)
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PoRequest in) {
            // Priority when several are ready: confirmation, decline, buyer cancel.
            List<String> c = confirmations.getConditionResults(context);
            List<String> d = declines.getConditionResults(context);
            List<String> b = buyerCancels.getConditionResults(context);
            if (c != null && !c.isEmpty()) return decide(context, CONFIRMED, "supplier", c.get(0));
            if (d != null && !d.isEmpty()) return decide(context, DECLINED, "supplier", d.get(0));
            if (b != null && !b.isEmpty()) return decide(context, CANCELLED, "buyer", b.get(0));
            // Timer won. An answer admitted before this locked Execute still counts.
            if (!in.lateCheck && context.hasTimerFired()) {
                if (confirmations.size(context) + declines.size(context) + buyerCancels.size(context) > 0) {
                    windowClosed.set(context, true);
                    return StepDecision.goTo(AwaitAnswer.class, new PoRequest(in.purchaseOrderNumber, true));
                }
                return decide(context, CANCELLED, "timeout", "no supplier answer within 48 hours");
            }
            return StepDecision.forceFail("no decision condition fired");
        }

        private StepDecision decide(Context context, String result, String reason, String note) {
            windowClosed.set(context, true);
            outcome.set(context, result);
            outcomeReason.set(context, reason);
            outcomeNote.set(context, note);
            if (CONFIRMED.equals(result)) {
                return StepDecision.goTo(HandOffToFulfilment.class, context.getFlowId());
            }
            return StepDecision.gracefulComplete(result);
        }
    }

    // dex:group group-id:fulfilment group-label:"Fulfilment"
    // dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
    final class HandOffToFulfilment implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .heartbeatTimeout(Duration.ofSeconds(60))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String poNumber) {
            // Keyed by the PO number, so a repeat of this call refers to the same purchase order.
            try {
                String body = mapper.writeValueAsString(java.util.Map.of("purchase_order_number", poNumber));
                HttpRequest req = HttpRequest.newBuilder(URI.create(servicesUrl + "/fulfilment/purchase-orders"))
                        .timeout(Duration.ofSeconds(20))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(body)).build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() != 200) {
                    throw new RuntimeException("fulfilment returned " + resp.statusCode() + ": " + resp.body());
                }
                JsonNode json = mapper.readTree(resp.body());
                fulfilmentNumber.set(context, json.get("fulfilment_number").asText());
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new RuntimeException(e);
            } catch (java.io.IOException e) {
                throw new RuntimeException(e);
            }
            return StepDecision.gracefulComplete(CONFIRMED);
        }
    }
}

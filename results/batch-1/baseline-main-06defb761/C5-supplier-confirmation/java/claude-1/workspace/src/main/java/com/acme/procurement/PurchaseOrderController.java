package com.acme.procurement;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.Optional;

/** Service boundary: starts the Flow, triggers every user action, reads state. */
public class PurchaseOrderController {
    public enum State { AWAITING_ANSWER, CONFIRMED, DECLINED, CANCELLED, NOT_FOUND }

    private final Client client;
    private final PurchaseOrderFlow flow;

    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String flowId(String purchaseOrderId) {
        return "purchase-order-" + purchaseOrderId;
    }

    /** Places the purchase order; repeating the same call is safe. */
    public void placePurchaseOrder(PurchaseOrderRequest order) {
        client.startFlow(flow, flowId(order.purchaseOrderId()), order, StartFlowOptions.newBuilder()
                .requestId("place-" + order.purchaseOrderId())
                .ignoreAlreadyStarted(true)
                .build());
    }

    public AnswerReceipt confirm(String purchaseOrderId, String note) {
        return invoke(purchaseOrderId, (stub, answer) -> client.invokeRPC(stub::confirmPurchaseOrder, answer), note);
    }

    public AnswerReceipt decline(String purchaseOrderId, String note) {
        return invoke(purchaseOrderId, (stub, answer) -> client.invokeRPC(stub::declinePurchaseOrder, answer), note);
    }

    /** Buyer cancels an order still waiting for an answer. */
    public AnswerReceipt cancel(String purchaseOrderId, String reason) {
        return invoke(purchaseOrderId, (stub, answer) -> client.invokeRPC(stub::cancelPurchaseOrder, answer), reason);
    }

    /** Current state, readable by suppliers and buyers, also after the order closed. */
    public State getState(String purchaseOrderId) {
        try {
            AttributeValues values = client.getAttributes(flowId(purchaseOrderId), flow.outcomeStatus);
            Optional<String> status = values.get(flow.outcomeStatus);
            return status.map(State::valueOf).orElse(State.AWAITING_ANSWER);
        } catch (FlowNotFoundException missing) {
            return State.NOT_FOUND;
        }
    }

    public Optional<PurchaseOrderOutcome> getOutcome(String purchaseOrderId) {
        try {
            AttributeValues values = client.getAttributes(flowId(purchaseOrderId), flow.outcomeStatus, flow.outcomeNote);
            return values.get(flow.outcomeStatus).map(status -> new PurchaseOrderOutcome(
                    purchaseOrderId, PurchaseOrderOutcome.Status.valueOf(status),
                    values.get(flow.outcomeNote).orElse("")));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    public Optional<String> getFulfilmentReference(String purchaseOrderId) {
        try {
            return client.getAttributes(flowId(purchaseOrderId), flow.fulfilmentReference)
                    .get(flow.fulfilmentReference);
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /** Waits (bounded) until the order has an outcome. */
    public Optional<PurchaseOrderOutcome> awaitOutcome(String purchaseOrderId, Duration timeout) {
        try {
            client.waitForFlow(flowId(purchaseOrderId), timeout);
        } catch (LongPollTimeoutException | RequestTimeoutException stillOpen) {
            // fall through: report what is known
        }
        return getOutcome(purchaseOrderId);
    }

    private interface RpcCall {
        AnswerReceipt call(PurchaseOrderFlow stub, SupplierAnswer answer);
    }

    private AnswerReceipt invoke(String purchaseOrderId, RpcCall call, String note) {
        String id = flowId(purchaseOrderId);
        try {
            return call.call(client.newRpcStub(PurchaseOrderFlow.class, id), new SupplierAnswer(note));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // The order closed first; its stored outcome is final and this answer changes nothing.
            State state = getState(purchaseOrderId);
            if (state == State.NOT_FOUND) {
                throw closed;
            }
            return new AnswerReceipt(false, state.name());
        }
    }
}

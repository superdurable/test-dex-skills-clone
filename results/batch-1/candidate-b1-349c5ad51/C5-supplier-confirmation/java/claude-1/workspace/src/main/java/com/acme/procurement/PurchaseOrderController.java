package com.acme.procurement;

import com.acme.procurement.PurchaseOrderFlow.AnswerNote;
import com.acme.procurement.PurchaseOrderFlow.PurchaseOrderRequest;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.util.Optional;

/** Service boundary: starts purchase orders, relays user actions, reads state. No business decisions here. */
public class PurchaseOrderController {

    /** What a supplier or buyer can read. {@code status} is empty only until the Flow's first Step ran. */
    public record PurchaseOrderState(String purchaseOrderId, String status, String note, String reason,
                                     String fulfilmentStatus, String fulfilmentReference) {}

    private final Client client;
    private final PurchaseOrderFlow flow;

    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    static String flowId(String purchaseOrderId) {
        return "purchase-order-" + purchaseOrderId;
    }

    /** Idempotent: repeating the start for the same purchase order is not an error. */
    public void placePurchaseOrder(PurchaseOrderRequest request) {
        client.startFlow(flow, flowId(request.purchaseOrderId()), request,
                StartFlowOptions.newBuilder()
                        .requestId("start-" + request.purchaseOrderId())
                        .ignoreAlreadyStarted(true)
                        .build());
    }

    /** Supplier action. Returns the outcome already decided, or AWAITING_SUPPLIER_ANSWER when accepted. */
    public String confirm(String purchaseOrderId, String note) {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(purchaseOrderId));
        return answer(() -> client.invokeRPC(stub::confirmPurchaseOrder, new AnswerNote(note)), purchaseOrderId);
    }

    /** Supplier action. */
    public String decline(String purchaseOrderId, String note) {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(purchaseOrderId));
        return answer(() -> client.invokeRPC(stub::declinePurchaseOrder, new AnswerNote(note)), purchaseOrderId);
    }

    /** Buyer action, only effective while the order still waits for an answer. */
    public String cancel(String purchaseOrderId, String note) {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(purchaseOrderId));
        return answer(() -> client.invokeRPC(stub::cancelPurchaseOrder, new AnswerNote(note)), purchaseOrderId);
    }

    private String answer(java.util.function.Supplier<String> rpc, String purchaseOrderId) {
        try {
            return rpc.get();
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // The Flow already closed: the outcome is final and readable.
            return getState(purchaseOrderId).status();
        }
    }

    /** Readable by suppliers and buyers at any time, also after the order closed. */
    public PurchaseOrderState getState(String purchaseOrderId) {
        AttributeValues v = client.getAttributes(flowId(purchaseOrderId),
                flow.orderStatus, flow.outcomeNote, flow.outcomeReason, flow.fulfilmentStatus, flow.fulfilmentReference);
        return new PurchaseOrderState(purchaseOrderId,
                v.get(flow.orderStatus).orElse(null), v.get(flow.outcomeNote).orElse(null),
                v.get(flow.outcomeReason).orElse(null), v.get(flow.fulfilmentStatus).orElse(null),
                v.get(flow.fulfilmentReference).orElse(null));
    }
}

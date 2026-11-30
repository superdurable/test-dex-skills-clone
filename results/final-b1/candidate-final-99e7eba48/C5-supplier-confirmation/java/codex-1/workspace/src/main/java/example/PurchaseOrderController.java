package example;

import io.superdurable.dex.*;

/** Trusted application boundary; calls report submission, not the eventual decision. */
public final class PurchaseOrderController {
    private final Client client;
    private final PurchaseOrderFlow flow;
    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) { this.client = client; this.flow = flow; }
    private String id(String orderId) {
        if (orderId == null || orderId.isBlank() || orderId.contains("/")) throw new IllegalArgumentException("Invalid order ID");
        return "purchase-order-" + orderId;
    }
    private String note(String value) {
        if (value == null || value.isBlank() || value.length() > 500) throw new IllegalArgumentException("Note must contain 1 to 500 characters");
        return value;
    }
    public String start(String orderId, String requestId) {
        if (requestId == null || requestId.isBlank()) throw new IllegalArgumentException("Request ID required");
        return client.startFlow(flow, id(orderId), new PurchaseOrderFlow.Order(orderId), StartFlowOptions.newBuilder()
                .requestId(requestId).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).build());
    }
    public void confirm(String orderId, String note) { client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, id(orderId))::confirmPurchaseOrder, note(note)); }
    public void decline(String orderId, String note) { client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, id(orderId))::declinePurchaseOrder, note(note)); }
    public void cancel(String orderId, String reason) { client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, id(orderId))::cancelPurchaseOrder, note(reason)); }
    public PurchaseOrderFlow.Outcome read(String orderId) {
        return client.getAttributes(id(orderId), flow.outcome).get(flow.outcome).orElse(new PurchaseOrderFlow.Outcome("waiting", ""));
    }
}

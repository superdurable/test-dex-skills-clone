package example;

import io.superdurable.dex.*;
import java.util.Optional;

/** Minimal application boundary; the caller provides authentication and authorization. */
public final class PurchaseOrderController {
    private final Client client;
    private final PurchaseOrder flow;
    public PurchaseOrderController(Client client, PurchaseOrder flow) { this.client = client; this.flow = flow; }
    private String id(String orderId) { return "purchase-order-" + orderId; }
    public String start(String orderId, String requestId) {
        return client.startFlow(flow, id(orderId), new PurchaseOrder.Input(orderId),
                StartFlowOptions.newBuilder().requestId(requestId).ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW).build());
    }
    public void confirm(String orderId, String note) {
        client.invokeRPC(client.newRpcStub(PurchaseOrder.class, id(orderId))::confirmPurchaseOrder, new PurchaseOrder.Answer(note));
    }
    public void decline(String orderId, String note) {
        client.invokeRPC(client.newRpcStub(PurchaseOrder.class, id(orderId))::declinePurchaseOrder, new PurchaseOrder.Answer(note));
    }
    public void cancel(String orderId) {
        client.invokeRPC(client.newRpcStub(PurchaseOrder.class, id(orderId))::cancelPurchaseOrder);
    }
    public Optional<PurchaseOrder.Outcome> read(String orderId) {
        AttributeRead<PurchaseOrder.Outcome> read = flow.outcome;
        return client.getAttributes(id(orderId), read).get(read);
    }
}

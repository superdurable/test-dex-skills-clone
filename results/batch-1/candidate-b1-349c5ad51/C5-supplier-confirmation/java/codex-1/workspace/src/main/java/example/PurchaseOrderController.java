package example;

import io.superdurable.dex.*;
import java.util.Optional;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/** A transport-independent controller; the caller supplies a unique order ID. */
public final class PurchaseOrderController {
    private final Client client;
    private final PurchaseOrderFlow flow;
    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) {
        this.client = client; this.flow = flow;
    }
    public String start(String orderId, String supplier, String goods) {
        if (orderId == null || orderId.isBlank() || supplier == null || supplier.isBlank() || goods == null || goods.isBlank())
            throw new IllegalArgumentException("Order ID, supplier and goods are required");
        String requestId = requestId(orderId, supplier, goods);
        return client.startFlow(flow, orderId, new PurchaseOrderFlow.Order(supplier, goods),
                StartFlowOptions.newBuilder().requestId(requestId).idReusePolicy(IdReusePolicy.DISALLOW).build());
    }
    private static String requestId(String... fields) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (String field : fields) {
                byte[] bytes = field.getBytes(StandardCharsets.UTF_8);
                digest.update(java.nio.ByteBuffer.allocate(4).putInt(bytes.length).array());
                digest.update(bytes);
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }
    public void confirm(String orderId, String note) {
        client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, orderId)::confirmPurchaseOrder, new PurchaseOrderFlow.Answer(note));
    }
    public void decline(String orderId, String note) {
        client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, orderId)::declinePurchaseOrder, new PurchaseOrderFlow.Answer(note));
    }
    public void cancel(String orderId) {
        client.invokeRPC(client.newRpcStub(PurchaseOrderFlow.class, orderId)::cancelPurchaseOrder);
    }
    public Optional<PurchaseOrderFlow.Outcome> state(String orderId) {
        return client.getAttributes(orderId, flow.outcome).get(flow.outcome);
    }
}

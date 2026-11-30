package example.purchaseorders;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;

import java.util.List;

/** A minimal controller: place a purchase order, answer or cancel it, and read its outcome. */
public class PurchaseOrderController {
    private final Client client;
    private final PurchaseOrderConfirmationFlow flow;

    public PurchaseOrderController(final Client client, final PurchaseOrderConfirmationFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String purchaseOrderFlowId(final String purchaseOrderNumber) {
        return "purchase-order-" + purchaseOrderNumber;
    }

    /** Starts one run per purchase order number; a repeated start starts nothing new. */
    public String placePurchaseOrder(final String purchaseOrderNumber) {
        final String flowId = purchaseOrderFlowId(purchaseOrderNumber);
        try {
            client.startFlow(flow, flowId, purchaseOrderNumber);
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The purchase order already has its run.
        }
        return flowId;
    }

    /** Returns false when the order is already closed; an accepted answer may still lose. */
    public boolean answer(final String purchaseOrderNumber, final boolean confirm, final String note) {
        final PurchaseOrderConfirmationFlow stub = stub(purchaseOrderNumber);
        try {
            if (confirm) {
                client.invokeRPC(stub::confirmPurchaseOrder, note);
            } else {
                client.invokeRPC(stub::declinePurchaseOrder, note);
            }
            return true;
        } catch (final FlowNotActiveOrNotFoundException closed) {
            return false;
        }
    }

    /** Returns false when the purchase order is already closed. */
    public boolean cancel(final String purchaseOrderNumber, final String reason) {
        try {
            client.invokeRPC(stub(purchaseOrderNumber)::cancelPurchaseOrder, reason);
            return true;
        } catch (final FlowNotActiveOrNotFoundException closed) {
            return false;
        }
    }

    /** Waits for the final outcome: confirmed, declined, or cancelled. */
    public String readOutcome(final String purchaseOrderNumber) {
        final FlowResult result = client.waitForFlow(purchaseOrderFlowId(purchaseOrderNumber));
        return result.getSingleOutput(String.class);
    }

    private PurchaseOrderConfirmationFlow stub(final String purchaseOrderNumber) {
        return client.newRpcStub(PurchaseOrderConfirmationFlow.class, purchaseOrderFlowId(purchaseOrderNumber));
    }

    public static PurchaseOrderController create(final String serverAddress) {
        final PurchaseOrderConfirmationFlow flow =
                new PurchaseOrderConfirmationFlow(new FakeFulfilmentService());
        final BlobCache cache =
                BlobCache.open(new BlobCacheConfig(".dex-blob-cache/purchase-orders", 256L * 1024 * 1024));
        final ClientOptions options = ClientOptions.newBuilder().serverAddress(serverAddress).build();
        final Client client = new Client(new Registry(List.of(flow)), cache, options);
        return new PurchaseOrderController(client, flow);
    }
}

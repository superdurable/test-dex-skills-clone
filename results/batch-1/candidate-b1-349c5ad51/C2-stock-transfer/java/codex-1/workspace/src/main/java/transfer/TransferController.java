package transfer;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;

/** Minimal application boundary. The only user action is starting a transfer. */
public final class TransferController {
    public record State(String status, String detail) { }
    private final Client client;
    private final TransferFlow flow;
    public TransferController(Client client, TransferFlow flow) { this.client = client; this.flow = flow; }
    public String start(String transferId, String requestId, TransferFlow.Request request) {
        if (transferId == null || transferId.isBlank() || requestId == null || requestId.isBlank() || request == null
                || request.source() == null || request.source().isBlank() || request.destination() == null || request.destination().isBlank()
                || request.source().equals(request.destination()) || request.product() == null || request.product().isBlank() || request.quantity() <= 0) {
            throw new IllegalArgumentException("A transfer needs distinct warehouses, a product, and a positive quantity");
        }
        return client.startFlow(flow, transferId, request, StartFlowOptions.newBuilder().requestId(requestId).idReusePolicy(IdReusePolicy.DISALLOW).ignoreAlreadyStarted(true).build());
    }
    public State state(String transferId) {
        AttributeValues values = client.getAttributes(transferId, flow.status, flow.detail);
        return new State(values.get(flow.status).orElse("in progress"), values.get(flow.detail).orElse(""));
    }
}

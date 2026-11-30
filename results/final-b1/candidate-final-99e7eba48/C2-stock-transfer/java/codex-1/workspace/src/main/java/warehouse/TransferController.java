package warehouse;

import io.superdurable.dex.*;

/** The only user actions are starting a transfer and reading its state. */
public final class TransferController {
    private final Client client;
    private final TransferFlow flow;
    public record State(String status, String detail) {}
    public TransferController(Client client, TransferFlow flow) { this.client = client; this.flow = flow; }
    public String start(String transferId, String requestId, TransferRequest request) {
        if (transferId == null || transferId.isBlank() || requestId == null || requestId.isBlank())
            throw new IllegalArgumentException("transferId and requestId are required");
        client.startFlow(flow, transferId, request, StartFlowOptions.newBuilder()
                .requestId(requestId).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.status, "in progress").build());
        return transferId;
    }
    public State read(String transferId) {
        AttributeValues values = client.getAttributes(transferId, flow.status, flow.detail);
        return new State(values.get(flow.status).orElse("in progress"), values.get(flow.detail).orElse(""));
    }
}

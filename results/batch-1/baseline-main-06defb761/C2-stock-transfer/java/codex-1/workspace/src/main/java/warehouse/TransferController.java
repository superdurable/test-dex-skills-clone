package warehouse;

import io.superdurable.dex.Client;
import io.superdurable.dex.StartFlowOptions;
import java.util.Optional;

/** Application boundary: the only user actions are starting and reading a transfer. */
public final class TransferController {
    private final Client client;
    private final TransferFlow flow;
    public TransferController(Client client, TransferFlow flow) { this.client = client; this.flow = flow; }
    public String startTransfer(String transferId, String requestId, Transfer transfer) {
        if (transferId == null || transferId.isBlank() || requestId == null || requestId.isBlank())
            throw new IllegalArgumentException("Stable transfer and request IDs are required");
        transfer.validate();
        client.startFlow(flow, transferId, transfer, StartFlowOptions.newBuilder()
            .requestId(requestId).ignoreAlreadyStarted(true).idReusePolicy(io.superdurable.dex.IdReusePolicy.DISALLOW).addAttribute(flow.status, "in progress").build());
        return transferId;
    }
    public State getTransfer(String transferId) {
        var values = client.getAttributes(transferId, flow.status, flow.detail);
        return new State(values.get(flow.status).orElse("in progress"), values.get(flow.detail));
    }
    public record State(String status, Optional<String> detail) {}
}

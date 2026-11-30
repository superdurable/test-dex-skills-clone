package com.acme.transfers;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.util.Optional;

/**
 * Service boundary. The only user actions are: start a transfer, and read its status.
 * (Staff cannot change a running transfer; its state is only written by the Flow.)
 */
public class TransferController {
    private final Client client;
    private final TransferFlow flow;

    public TransferController(Client client, TransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    /** Stable across retries of the same logical request; differs for a different request. */
    static String requestIdFor(TransferRequest r) {
        String whole = String.join("|", r.transferId(), r.productId(), r.sourceWarehouse(),
                r.destinationWarehouse(), String.valueOf(r.quantity()), String.valueOf(r.note()));
        return "start-" + r.transferId() + "-"
                + java.util.UUID.nameUUIDFromBytes(whole.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

    static String flowIdFor(String transferId) {
        return "transfer-" + transferId;
    }

    /**
     * Starts the transfer. Safe to call again with the same request after a timeout: the Flow ID
     * comes from the transfer ID and the request ID from the whole request, so a repeat attaches
     * to the same run. Returns the run ID.
     */
    public String startTransfer(TransferRequest request) {
        if (request.transferId() == null || request.transferId().isBlank()
                || request.productId() == null || request.productId().isBlank()
                || request.sourceWarehouse() == null || request.destinationWarehouse() == null
                || request.sourceWarehouse().equals(request.destinationWarehouse())
                || request.quantity() <= 0) {
            throw new IllegalArgumentException("invalid transfer request");
        }
        return client.startFlow(flow, flowIdFor(request.transferId()), request, StartFlowOptions.newBuilder()
                .requestId(requestIdFor(request))
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.transferStatus, TransferStatusView.IN_PROGRESS)
                .addAttribute(flow.transferDetail, "checking source stock")
                .addAttribute(flow.reachedStage, 0)
                .build());
    }

    /** Reads committed state without needing a Worker. Empty when no such transfer exists. */
    public Optional<TransferStatusView> getTransferStatus(String transferId) {
        try {
            AttributeValues values = client.getAttributes(
                    flowIdFor(transferId), flow.transferStatus, flow.transferDetail);
            return Optional.of(new TransferStatusView(
                    transferId,
                    values.get(flow.transferStatus).orElse(TransferStatusView.IN_PROGRESS),
                    values.get(flow.transferDetail).orElse("")));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }
}

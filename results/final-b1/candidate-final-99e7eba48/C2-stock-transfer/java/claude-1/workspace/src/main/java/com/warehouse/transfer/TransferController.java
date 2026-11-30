package com.warehouse.transfer;

import com.warehouse.transfer.TransferFlow.TransferRequest;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.util.Optional;

/** Minimal boundary: start a transfer and read its state. Starting is the only user action. */
public final class TransferController {
    private final Client client;
    private final TransferFlow flow;

    public TransferController(Client client, TransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String flowIdFor(String transferId) {
        return "transfer-" + transferId;
    }

    /** Idempotent: starting the same transfer ID again returns the same Flow. Returns the Flow ID. */
    public String startTransfer(TransferRequest request) {
        if (request.transferId() == null || request.transferId().isBlank()
                || request.productId() == null || request.productId().isBlank()
                || request.sourceWarehouse() == null || request.destinationWarehouse() == null
                || request.sourceWarehouse().equals(request.destinationWarehouse())
                || request.quantity() <= 0) {
            throw new IllegalArgumentException("transfer needs an ID, product, positive quantity and two different warehouses");
        }
        String flowId = flowIdFor(request.transferId());
        client.startFlow(flow, flowId, request, StartFlowOptions.newBuilder()
                .requestId("start-" + request.transferId())
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.transferStatus, TransferFlow.IN_PROGRESS)
                .build());
        return flowId;
    }

    /** Current state from committed Attributes; empty when no such transfer exists. */
    public Optional<TransferState> getTransferState(String transferId) {
        try {
            AttributeValues values = client.getAttributes(flowIdFor(transferId), flow.transferStatus, flow.transferDetail);
            return Optional.of(new TransferState(
                    transferId,
                    values.get(flow.transferStatus).orElse(TransferFlow.IN_PROGRESS),
                    values.get(flow.transferDetail).orElse("")));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }
}
